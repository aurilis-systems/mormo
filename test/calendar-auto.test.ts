import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { queryActivity } from "../src/activity.js";
import { TOOLS, toolByName } from "../src/tools/index.js";
import type { CalendarEvent, CalendarSource, NewEvent } from "../src/integrations/calendar.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// calendar_create runs unasked only when the owner's own message started the turn, nobody is
// invited, the calendar is one of the owner's own, and the event is a single plausible one.
// Everything else asks exactly as before.

const NOW = Date.UTC(2026, 10, 28, 15); // Sat 2026-11-28 10:00 New York
const LUNCH = { calendar: "personal", title: "Lunch with Ana", start: "2026-12-02T12:30:00-05:00", end: "2026-12-02T13:45:00-05:00", location: "Café Lisboa" };
const DENTIST: CalendarEvent = { calendar: "personal", id: "dent1", title: "Dentist", start: "2026-12-04T10:00:00-05:00", end: "2026-12-04T11:00:00-05:00", allDay: false };

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-calauto-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard", own_calendars: ["personal"],
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const created: (NewEvent & { calendar: string })[] = [];
  const google = (name: string): CalendarSource => ({
    name, label: name, writable: true,
    list: async () => [],
    create: async (ev) => (created.push({ ...ev, calendar: name }), `https://calendar.google.com/event?eid=${created.length}`),
    get: async (id) => (id === DENTIST.id ? DENTIST : undefined),
    update: async () => "https://calendar.google.com/event?eid=u",
    remove: async () => {},
  });
  const proton: CalendarSource = { name: "proton", label: "Proton (read-only)", writable: false, list: async () => [] };
  const ctx = {
    cfg, db, pages: { publish: () => "https://mormo.example/p/1" }, mail: new Map(), sendToOwner: async () => {}, now: () => NOW,
    calendars: new Map([["personal", google("personal")], ["work", google("work")], ["proton", proton]]),
  } as unknown as ToolCtx;
  return { agent: new Agent(ctx, "test system", TOOLS), ctx, db, created };
}

type RunTool = (c: unknown, n: string[], p: boolean, f: string[], kind: string) => Promise<{ content: string; is_error?: boolean }>;

/** Call a tool the way the model does in a turn of this kind. */
async function call(agent: Agent, name: string, input: unknown, kind = "owner") {
  const notices: string[] = [];
  const r = await (agent as unknown as { runTool: RunTool }).runTool({ type: "tool_use", id: "t1", name, input }, notices, true, [], kind);
  return { result: String(r.content), error: r.is_error, notices };
}

const asks = (r: { result: string; error?: boolean; notices: string[] }) => !r.error && /awaiting_owner_approval/.test(r.result) && r.notices.length === 1;

test("calendar_create: the owner's own message, no attendees, own calendar: added at once, said so, and logged", async () => {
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
  assert.deepEqual([row!.type, row!.outcome, row!.detail], ["calendar_create", "completed", "auto-approved, owner-initiated"]);
  assert.match(row!.summary, /Lunch with Ana.*personal/);
  assert.deepEqual(row!.links, [{ label: "event", url: "https://calendar.google.com/event?eid=1" }]);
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
  assert.deepEqual([row!.outcome, row!.detail], ["completed", null], "an approved run isn't marked auto-approved");
});

test("calendar_create: a turn the owner didn't type still asks, even with no attendees", async () => {
  for (const kind of ["event", "triage", "task", "invite", "booking", "approval", "followup"]) {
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

test("calendar_update and calendar_delete still ask in the owner's own turn", async () => {
  const { agent } = setup();
  assert.ok(asks(await call(agent, "calendar_update", { calendar: "personal", event_id: "dent1", start: "2026-12-04T11:00:00-05:00", end: "2026-12-04T12:00:00-05:00" })));
  assert.ok(asks(await call(agent, "calendar_delete", { calendar: "personal", event_id: "dent1" })));
});

test("calendar_create: a run inside a turn that doesn't qualify refuses, whatever needsApproval said", async () => {
  const { ctx, created } = setup();
  const tool = toolByName.get("calendar_create")!;
  await assert.rejects(tool.run(tool.input.parse({ ...LUNCH, attendees: ["ana@example.com"] }), { ...ctx, turnKind: "owner" }), /needs the owner's approval/);
  await assert.rejects(tool.run(tool.input.parse(LUNCH), { ...ctx, turnKind: "event" }), /needs the owner's approval/);
  assert.equal(created.length, 0);
});
