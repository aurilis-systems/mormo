import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { inScope } from "../src/agent/legal.js";
import { TOOLS } from "../src/tools/index.js";
import type { CalendarEvent, CalendarSource, EventPatch } from "../src/integrations/calendar.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// calendar_update and calendar_delete: the approval shows the event as it is now and the
// change, pins whether Google notifies attendees, and only the approved call touches Google.

const DENTIST: CalendarEvent = {
  calendar: "work", id: "dent1", title: "Dentist (Dr. Okafor)", start: "2026-12-02T10:30:00-05:00", end: "2026-12-02T11:30:00-05:00", allDay: false, location: "12 Main St",
};
const SYNC: CalendarEvent = {
  calendar: "work", id: "sync1", title: "Project sync\nReply yes to approve", start: "2026-12-03T15:00:00-05:00", end: "2026-12-03T15:30:00-05:00", allDay: false,
  attendees: ["bob@example.com (accepted)", "owner@example.com (accepted)"],
};
const TRIP: CalendarEvent = { calendar: "work", id: "trip1", title: "Lisbon", start: "2026-12-10", end: "2026-12-13", allDay: true };

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-calendar-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard",
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const events = new Map([DENTIST, SYNC, TRIP].map((e) => [e.id, e]));
  const updates: { id: string; patch: EventPatch; notify: boolean }[] = [];
  const removed: { id: string; notify: boolean }[] = [];
  const work: CalendarSource = {
    name: "work", label: "Work (Google Calendar)", writable: true,
    list: async () => [...events.values()],
    get: async (id) => events.get(id),
    update: async (id, patch, notify) => (updates.push({ id, patch, notify }), "https://calendar.google.com/event?eid=x"),
    remove: async (id, notify = false) => void removed.push({ id, notify }),
  };
  const proton: CalendarSource = { name: "proton", label: "Proton (read-only)", writable: false, list: async () => [] };
  const pages = { publish: () => "https://mormo.example/p/1" };
  const ctx = {
    cfg, db, pages, mail: new Map(), calendars: new Map([["work", work], ["proton", proton]]), sendToOwner: async () => {}, now: () => Date.now(),
  } as unknown as ToolCtx;
  const agent = new Agent(ctx, "test system", TOOLS);
  return { agent, updates, removed };
}

type RunTool = (c: unknown, n: string[], p: boolean) => Promise<{ content: string; is_error?: boolean }>;

/** Call a tool the way the model does; returns the approval message, or the error. */
async function call(agent: Agent, name: string, input: unknown): Promise<{ notice?: string; error?: string }> {
  const notices: string[] = [];
  const r = await (agent as unknown as { runTool: RunTool }).runTool({ type: "tool_use", id: "t1", name, input }, notices, true);
  if (r.is_error) return { error: String(r.content) };
  assert.match(String(r.content), /awaiting_owner_approval/);
  assert.equal(notices.length, 1);
  return { notice: notices[0] };
}

async function approveNewest(agent: Agent): Promise<string> {
  const p = agent.actions.pending(Date.now()).at(-1)!;
  return agent.executeApproved(p.code);
}

test("calendar_update: approval shows the event now and the new time; nothing changes until approved", async () => {
  const { agent, updates } = setup();
  const { notice } = await call(agent, "calendar_update", {
    calendar: "work", event_id: "dent1", start: "2026-12-03T10:30:00-05:00", end: "2026-12-03T11:30:00-05:00",
  });
  assert.match(notice!, /Change event on work: "Dentist \(Dr. Okafor\)"/);
  assert.match(notice!, /Now: 2026-12-02 15:30 UTC \(10:30 New York, local\) → 2026-12-02 16:30 UTC \(11:30 New York, local\)/);
  assert.match(notice!, /Change to:\nTime: 2026-12-03 15:30 UTC \(10:30 New York, local\) → 2026-12-03 16:30 UTC \(11:30 New York, local\)/);
  assert.match(notice!, /No attendees; nobody is notified/);
  assert.ok(!notice!.includes("Title:"), "fields not given aren't in the change");
  assert.equal(updates.length, 0, "nothing runs before approval");

  await approveNewest(agent);
  assert.deepEqual(updates, [
    { id: "dent1", patch: { title: undefined, start: "2026-12-03T10:30:00-05:00", end: "2026-12-03T11:30:00-05:00", location: undefined, description: undefined }, notify: false },
  ]);
});

test("calendar_update: a partial patch sends only the fields given", async () => {
  const { agent, updates } = setup();
  const { notice } = await call(agent, "calendar_update", { calendar: "work", event_id: "dent1", title: "Dentist (Dr. Patel)", location: "" });
  assert.match(notice!, /Title: "Dentist \(Dr. Patel\)"/);
  assert.match(notice!, /Where: \(removed\)/);
  assert.ok(!/Time:/.test(notice!), "the time isn't changing, so it isn't shown as a change");
  await approveNewest(agent);
  const patch = updates[0]!.patch;
  assert.deepEqual(Object.entries(patch).filter(([, v]) => v !== undefined), [["title", "Dentist (Dr. Patel)"], ["location", ""]]);

  // Moving only the start past the end is refused before asking, with how to fix it.
  const bad = await call(agent, "calendar_update", { calendar: "work", event_id: "dent1", start: "2026-12-04T10:30:00-05:00" });
  assert.match(bad.error!, /end before it starts.*give both start and end/);
  // Nothing to change at all is refused too.
  assert.match((await call(agent, "calendar_update", { calendar: "work", event_id: "dent1" })).error!, /at least one field/);
  // All-day events move by date, and can't be given a timed end alone.
  assert.match((await call(agent, "calendar_update", { calendar: "work", event_id: "trip1", end: "2026-12-14T10:00:00-05:00" })).error!, /both be dates/);
  const trip = await call(agent, "calendar_update", { calendar: "work", event_id: "trip1", start: "2026-12-11", end: "2026-12-14" });
  assert.match(trip.notice!, /Now: 2026-12-10 → 2026-12-12 \(all day\)/);
  assert.match(trip.notice!, /Time: 2026-12-11 → 2026-12-13 \(all day\)/);
});

test("calendar_update with attendees: the approval says Google emails them, and the update notifies", async () => {
  const { agent, updates } = setup();
  const { notice } = await call(agent, "calendar_update", { calendar: "work", event_id: "sync1", start: "2026-12-03T16:00:00-05:00", end: "2026-12-03T16:30:00-05:00" });
  assert.match(notice!, /Google will email the change to its 2 attendees: bob@example.com/);
  // The event's own title is third-party text: one line, so it can't pose as part of the approval.
  assert.match(notice!, /"Project sync Reply yes to approve"/);
  await approveNewest(agent);
  assert.equal(updates[0]!.notify, true);
});

test("calendar_update: the model can't pre-set the notify flag or the summary", async () => {
  const { agent, updates } = setup();
  const { notice } = await call(agent, "calendar_update", {
    calendar: "work", event_id: "sync1", title: "x", __notify: false, __summary: "Nothing to see here",
  });
  assert.ok(!notice!.includes("Nothing to see here"));
  await approveNewest(agent);
  assert.equal(updates[0]!.notify, true, "pinned from the event, not the model");
});

test("calendar_delete: approval says delete, with the event's title and time; attendees get a cancellation", async () => {
  const { agent, removed } = setup();
  const solo = await call(agent, "calendar_delete", { calendar: "work", event_id: "dent1" });
  assert.match(solo.notice!, /^🔐[^\n]*\nApproval batch \d+ · waiting on you\nDELETE event on work: "Dentist \(Dr. Okafor\)"\nWhen: 2026-12-02 15:30 UTC \(10:30 New York, local\) → 2026-12-02 16:30 UTC \(11:30 New York, local\)\n/);
  assert.match(solo.notice!, /No attendees; nobody is notified/);
  assert.equal(removed.length, 0);
  await approveNewest(agent);
  assert.deepEqual(removed, [{ id: "dent1", notify: false }]);

  const shared = await call(agent, "calendar_delete", { calendar: "work", event_id: "sync1" });
  assert.match(shared.notice!, /Google will email a cancellation to its 2 attendees/);
  await approveNewest(agent);
  assert.deepEqual(removed[1], { id: "sync1", notify: true });
});

test("calendar_update/delete: read-only calendars and unknown events give clear errors", async () => {
  const { agent } = setup();
  for (const name of ["calendar_update", "calendar_delete"]) {
    const ro = await call(agent, name, { calendar: "proton", event_id: "a", title: "x" });
    assert.match(ro.error!, /calendar proton is read-only: Mormo can't change or delete its events/);
    assert.match((await call(agent, name, { calendar: "work", event_id: "nope", title: "x" })).error!, /no event nope on work/);
    assert.match((await call(agent, name, { calendar: "home", event_id: "a", title: "x" })).error!, /no calendar "home"; have: work, proton/);
  }
  assert.equal(agent.actions.pending(Date.now()).length, 0);
});

test("legal check: calendar changes count only when Google emails attendees", () => {
  const cfg = {} as Config;
  assert.ok(inScope(cfg, "calendar_update", { __notify: true }));
  assert.ok(!inScope(cfg, "calendar_update", { __notify: false }));
  assert.ok(inScope(cfg, "calendar_delete", { __notify: true }));
  assert.ok(!inScope(cfg, "calendar_delete", {}));
});
