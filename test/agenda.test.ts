import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type DB } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { TOOLS, toolByName } from "../src/tools/index.js";
import { AGENDA_KEEP_CLOSED_MS, addItem, closeItem, listItems, pruneAgenda } from "../src/proactive/agenda.js";
import { Scheduler } from "../src/proactive/scheduler.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// Build 1 of docs/plans/proactive-loop-plan.md: the agenda store and its tools. Items are written
// and closed only in the owner's own turns and approval follow-ups; conditions are typed.

process.env.ANTHROPIC_API_KEY ??= "test-key";
const NOW = Date.UTC(2026, 11, 28, 15); // Mon 2026-12-28 10:00 New York
const CHAIN = { title: "Rebuild #157 after #163 ships", next_step: "Ask for a rebuild of #157 (code_change_request)", waits_on: [{ type: "ship", id: "163" }] };

function setup(home = mkdtempSync(join(tmpdir(), "mormo-agenda-"))) {
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard",
    session: { idle_hours: 12, max_messages: 240, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const ctx = { cfg, db, pages: { publish: () => "https://mormo.example/p/1" }, mail: new Map(), calendars: new Map(), sendToOwner: async () => {}, now: () => NOW } as unknown as ToolCtx;
  return { home, db, cfg, agent: new Agent(ctx, "test system", TOOLS) };
}

type RunTool = (c: unknown, n: string[], p: boolean, f: string[], kind: string) => Promise<{ content: string; is_error?: boolean }>;

/** Call a tool the way the model does in a turn of this kind. */
async function call(agent: Agent, name: string, input: unknown, kind = "owner") {
  const r = await (agent as unknown as { runTool: RunTool }).runTool({ type: "tool_use", id: "t1", name, input }, [], true, [], kind);
  return { result: String(r.content), error: !!r.is_error };
}

const count = (db: DB) => (db.prepare("SELECT COUNT(*) AS n FROM agenda").get() as { n: number }).n;

test("agenda: the schema is created with the plan's columns and status values", () => {
  const { db } = setup();
  const cols = (db.prepare("PRAGMA table_info(agenda)").all() as { name: string }[]).map((c) => c.name);
  for (const c of ["id", "title", "next_step", "waits_on", "due_at", "status", "source", "origin", "asks", "asked_at", "snooze_until", "created_at", "updated_at", "closed_at", "close_reason"])
    assert.ok(cols.includes(c), `missing column ${c}`);
  assert.ok((db.prepare("PRAGMA index_list(agenda)").all() as { name: string }[]).some((i) => i.name === "agenda_open"));
  assert.throws(() => db.prepare("INSERT INTO agenda(title, next_step, status, source, origin, created_at, updated_at) VALUES('t','n','bogus','owner','x',1,1)").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO agenda(title, next_step, source, origin, created_at, updated_at) VALUES('t','n','email','x',1,1)").run(), /CHECK/);
});

test("agenda: the owner says 'after #163 ships, rebuild #157', it's listed, and it survives a session reset and a restart", async () => {
  const { home, agent, db } = setup();
  const add = await call(agent, "agenda_add", CHAIN);
  assert.equal(add.error, false, add.result);
  const { id } = JSON.parse(add.result) as { id: number };

  const listed = JSON.parse((await call(agent, "agenda_list", {})).result) as { id: number; title: string; waits_on: unknown[]; status: string; source: string; origin: string }[];
  assert.equal(listed.length, 1);
  assert.deepEqual(
    { id: listed[0]!.id, title: listed[0]!.title, waits_on: listed[0]!.waits_on, status: listed[0]!.status, source: listed[0]!.source, origin: listed[0]!.origin },
    { id, title: CHAIN.title, waits_on: [{ type: "ship", id: "163" }], status: "open", source: "owner", origin: "owner message" },
  );

  // A new conversation, then a new process on the same state dir: the item is still there.
  (agent as unknown as { sessions: { reset(): void } }).sessions.reset();
  db.close();
  const again = setup(home);
  const after = JSON.parse((await call(again.agent, "agenda_list", {})).result) as { id: number; title: string }[];
  assert.deepEqual(after.map((r) => [r.id, r.title]), [[id, CHAIN.title]]);
});

test("agenda_add: works in approval follow-ups, refused from event, task and mail-woken turns", async () => {
  const { agent, db } = setup();
  const ok = await call(agent, "agenda_add", CHAIN, "approval");
  assert.equal(ok.error, false, ok.result);
  assert.equal(listItems(db)[0]!.origin, "approval follow-up");
  // Mail-woken standing tasks and scheduled ones both run as "task" turns (Agent.isolatedTurn).
  for (const kind of ["event", "task", "mail", "triage"]) {
    const r = await call(agent, "agenda_add", CHAIN, kind);
    assert.ok(r.error && /only works in the owner's own turn/.test(r.result), `${kind}: ${r.result}`);
  }
  assert.equal(count(db), 1);
  // Called by code with no turn at all, it's refused too.
  const tool = toolByName.get("agenda_add")!;
  await assert.rejects(tool.run(tool.input.parse(CHAIN), { db, now: () => NOW } as unknown as ToolCtx), /only works/);
});

test("agenda_close and agenda_snooze: refused outside owner and approval turns", async () => {
  const { agent, db } = setup();
  await call(agent, "agenda_add", CHAIN);
  for (const kind of ["event", "task"]) {
    assert.ok((await call(agent, "agenda_close", { id: 1, status: "dropped" }, kind)).error);
    assert.ok((await call(agent, "agenda_snooze", { id: 1, until: "2026-12-30T09:00:00-05:00" }, kind)).error);
  }
  const row = listItems(db)[0]!;
  assert.equal(row.status, "open");
  assert.equal(row.snooze_until, null);
});

test("agenda: add, list, snooze, close", async () => {
  const { agent, db } = setup();
  await call(agent, "agenda_add", CHAIN);
  const due = await call(agent, "agenda_add", { title: "Lisbon flights", next_step: "Ask whether to book", waits_on: [{ type: "time", at: "2027-01-05T09:00:00-05:00" }], due: "2027-01-10T09:00:00-05:00" });
  assert.equal(due.error, false, due.result);
  const second = listItems(db)[1]!;
  assert.deepEqual(JSON.parse(second.waits_on), [{ type: "time", at: Date.parse("2027-01-05T09:00:00-05:00") }], "times are stored as ms");
  assert.equal(second.due_at, Date.parse("2027-01-10T09:00:00-05:00"));

  const snooze = await call(agent, "agenda_snooze", { id: 1, until: "2026-12-30T09:00:00-05:00" });
  assert.equal(snooze.error, false, snooze.result);
  assert.equal(listItems(db)[0]!.snooze_until, Date.parse("2026-12-30T09:00:00-05:00"));
  assert.ok((await call(agent, "agenda_snooze", { id: 1, until: "2026-12-01T09:00:00-05:00" })).error, "not into the past");
  const view = JSON.parse((await call(agent, "agenda_list", {})).result) as { snoozed_until: string | null }[];
  assert.ok(view[0]!.snoozed_until);

  const close = await call(agent, "agenda_close", { id: 1, status: "done", reason: "rebuilt" });
  assert.equal(close.error, false, close.result);
  assert.deepEqual(listItems(db).map((r) => r.id), [2], "closed items leave the open list");
  const all = listItems(db, true);
  assert.equal(all.find((r) => r.id === 1)!.status, "done");
  assert.equal(all.find((r) => r.id === 1)!.close_reason, "rebuilt");
  assert.ok((await call(agent, "agenda_close", { id: 1, status: "dropped" })).error, "already closed");
  assert.ok((await call(agent, "agenda_snooze", { id: 1, until: "2026-12-30T09:00:00-05:00" })).error, "closed items can't be snoozed");
  assert.ok((await call(agent, "agenda_close", { id: 99, status: "done" })).error, "unknown id");
});

test("agenda: free-text conditions are rejected; an item needs a condition or a due time", async () => {
  const { agent, db } = setup();
  for (const waits_on of [
    ["when Ana replies"],
    [{ type: "text", text: "when Ana replies" }],
    [{ type: "ship", id: "163", note: "and the tests look fine" }],
    [{ type: "ship", id: "the next one" }],
    [{ type: "time", at: "next Tuesday" }],
  ]) {
    const r = await call(agent, "agenda_add", { ...CHAIN, waits_on });
    assert.ok(r.error && /invalid input/.test(r.result), `${JSON.stringify(waits_on)}: ${r.result}`);
  }
  const bare = await call(agent, "agenda_add", { title: "Something", next_step: "Do it" });
  assert.ok(bare.error && /condition code can check, a due time/.test(bare.result), bare.result);
  // Code callers get the same rule.
  assert.throws(() => addItem(db, { title: "t", next_step: "n", waits_on: [{ type: "text" } as never], due_at: null, source: "code", origin: "test" }, NOW));
  assert.equal(count(db), 0);
  // Every typed condition is accepted.
  const all = [
    { type: "ship", id: "163" }, { type: "build", id: "163" }, { type: "approval", batch: 41 },
    { type: "time", at: "2027-01-05T09:00:00-05:00" }, { type: "reply", followup: 44 }, { type: "booking", kind: "flight", by: "2027-03-01" },
  ];
  const ok = await call(agent, "agenda_add", { ...CHAIN, waits_on: all });
  assert.equal(ok.error, false, ok.result);
});

test("agenda: housekeeping prunes closed rows after 90 days, never open ones", () => {
  const { db, cfg } = setup();
  const now = Date.now();
  const old = now - AGENDA_KEEP_CLOSED_MS - 86400_000;
  const item = (title: string) => addItem(db, { title, next_step: "n", waits_on: [], due_at: old, source: "owner", origin: "owner message" }, old);
  const openOld = item("open and old");
  const doneOld = item("done long ago");
  const droppedOld = item("dropped long ago");
  const doneRecent = item("done recently");
  closeItem(db, doneOld, "done", "", old);
  closeItem(db, droppedOld, "dropped", "", old);
  closeItem(db, doneRecent, "done", "", now - 86400_000);
  assert.equal(pruneAgenda(db, now), 2);
  assert.deepEqual(listItems(db, true).map((r) => r.id).sort(), [openOld, doneRecent].sort());

  // The scheduler's daily housekeeping runs it.
  const gone = item("dropped long ago, again");
  closeItem(db, gone, "dropped", "", old);
  const sched = new Scheduler({ cfg, db, agent: {} as never, mail: [], send: async () => {}, serial: (fn) => fn(), onError: (w, e) => { throw new Error(`${w}: ${e}`); } });
  (sched as unknown as { housekeeping(): void }).housekeeping();
  assert.ok(!listItems(db, true).some((r) => r.id === gone));
});

test("agenda tools: none acts on the world, none can approve anything", () => {
  for (const name of ["agenda_add", "agenda_list", "agenda_close", "agenda_snooze"]) {
    const t = toolByName.get(name);
    assert.ok(t, `${name} is registered`);
    assert.ok(!t.confirm && !t.autoApproveWhenNoPrivateData, `${name} has no approval of its own`);
  }
  assert.ok(toolByName.get("agenda_list")!.readsPrivateData);
});
