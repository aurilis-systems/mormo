import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openDb, type DB } from "../src/db.js";
import { Scheduler } from "../src/proactive/scheduler.js";
import { AppChat, ChatLog, recordTo } from "../src/app-chat.js";
import {
  DEFAULT_SNOOZES,
  doneReminder,
  getReminder,
  lastReminderCard,
  parsePreset,
  parseReminderCommand,
  presetsFrom,
  presetUntil,
  reminderCommand,
  reminderViews,
  snoozeReminder,
  type ReminderDeps,
} from "../src/reminders.js";
import { formatTime, isoWithOffset } from "../src/time.js";
import { TOOLS } from "../src/tools/index.js";
import type { CalendarEvent, CalendarSource, EventPatch } from "../src/integrations/calendar.js";
import type { Channel } from "../src/channels/types.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// Snoozing a reminder that went off, and Done (src/reminders.ts, docs/reminder-snooze.md).

const TZ = "America/New_York";
const BASE = "https://mormo.example";
const presets = presetsFrom(DEFAULT_SNOOZES);
const preset = (key: string) => presets.find((p) => p.key === key)!;
const utc = (s: string) => Date.parse(s);

test("presets: durations, tomorrow and next week at 08:00 local, across DST and past midnight", () => {
  const at = utc("2026-12-31T15:00:00Z"); // 10:00 New York
  assert.equal(presetUntil(preset("10m"), at, TZ), at + 10 * 60_000);
  assert.equal(presetUntil(preset("1h"), at, TZ), at + 3600_000);
  assert.equal(presetUntil(preset("3h"), at, TZ), at + 3 * 3600_000);
  assert.equal(presetUntil(preset("tomorrow"), at, TZ), utc("2027-01-01T13:00:00Z"), "08:00 EST, across the year");
  assert.equal(presetUntil(preset("next-week"), at, TZ), utc("2027-01-07T13:00:00Z"), "Thursday to Thursday");
  // 00:30 on New Year's Day is still New Year's Eve night: "tomorrow morning" is in 7.5 hours.
  const night = utc("2027-01-01T05:30:00Z");
  assert.equal(presetUntil(preset("tomorrow"), night, TZ), utc("2027-01-01T13:00:00Z"));
  assert.equal(presetUntil(preset("next-week"), night, TZ), utc("2027-01-07T13:00:00Z"));
  // At 04:30 the night is over: tomorrow is the next day.
  assert.equal(presetUntil(preset("tomorrow"), utc("2027-01-01T09:30:00Z"), TZ), utc("2027-01-02T13:00:00Z"));
  // DST starts 2027-03-14 and ends 2027-11-07 in New York: 08:00 stays 08:00 local.
  assert.equal(presetUntil(preset("tomorrow"), utc("2027-03-14T02:00:00Z"), TZ), utc("2027-03-14T12:00:00Z"), "21:00 EST Saturday → Sunday 08:00 EDT");
  assert.equal(presetUntil(preset("next-week"), utc("2027-03-10T17:00:00Z"), TZ), utc("2027-03-17T12:00:00Z"));
  assert.equal(presetUntil(preset("tomorrow"), utc("2027-11-07T02:00:00Z"), TZ), utc("2027-11-07T13:00:00Z"), "22:00 EDT Saturday → Sunday 08:00 EST");
  // The config's own choices, and what isn't one.
  assert.deepEqual(presets.map((p) => p.label), ["10 min", "1 hour", "3 hours", "tomorrow 08:00", "next week 08:00"]);
  assert.equal(presetUntil(parsePreset("tomorrow 07:15")!, at, TZ), utc("2027-01-01T12:15:00Z"));
  for (const bad of ["1h 08:00", "soon", "tomorrow 25:00", "0m"]) assert.equal(parsePreset(bad), undefined, bad);
  assert.deepEqual(presetsFrom(["1h", "60 minutes", "1 hour"]).map((p) => p.key), presets.map((p) => p.key), "a duplicate list falls back to the defaults");
});

test("typed replies: snooze and done, with or without a number; alerts keep #N", () => {
  assert.deepEqual(parseReminderCommand("snooze 1h"), { action: "snooze", preset: "1h" });
  assert.deepEqual(parseReminderCommand("Snooze tomorrow morning r12."), { action: "snooze", preset: "tomorrow", id: 12 });
  assert.deepEqual(parseReminderCommand("snooze next week reminder #4"), { action: "snooze", preset: "next-week", id: 4 });
  assert.deepEqual(parseReminderCommand("snooze 10 min"), { action: "snooze", preset: "10m" });
  assert.deepEqual(parseReminderCommand("done"), { action: "done" });
  assert.deepEqual(parseReminderCommand("done r3"), { action: "done", id: 3 });
  for (const t of ["snooze 1h #12", "snooze the gym thing", "done with that, what's next?"]) assert.equal(parseReminderCommand(t), undefined, t);
});

/** A database, a scheduler that sends into the chat log, and the snooze deps with a settable clock. */
function rig(calendars: CalendarSource[] = []) {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-reminders-")));
  const log = new ChatLog(db);
  const sent: string[] = [];
  const ch = recordTo(log, { name: "signal", start: async () => {}, send: async (t: string) => void sent.push(t), stop: async () => {} } as unknown as Channel);
  const s = new Scheduler({ cfg: { timezone: TZ }, db, mail: [], send: (t: string, f: unknown, k: never) => ch.send(t, undefined, k), serial: (f: () => Promise<unknown>) => f(), agent: { recordEvent: async () => {} } } as never);
  const tick = () => (s as unknown as { reminders(): Promise<void> }).reminders();
  let offset = 0;
  const d: ReminderDeps = { db, tz: TZ, presets, calendars, now: () => Date.now() + offset };
  const add = (text: string, due: number, repeat?: string) => Number(db.prepare("INSERT INTO reminders(text, due_at, repeat, created_at) VALUES(?, ?, ?, ?)").run(text, due, repeat ?? null, due).lastInsertRowid);
  /** Pretend the snooze has run out: its time moves into the past. */
  const runOut = (id: number) => db.prepare("UPDATE reminders SET due_at = CASE WHEN repeat IS NULL THEN ? ELSE due_at END, snoozed_until = ? WHERE id = ?").run(Date.now() - 1000, Date.now() - 1000, id);
  return { db, log, sent, tick, d, add, runOut, later: (ms: number) => (offset += ms) };
}

test("one-shot: it fires, snoozes under the same id, a double tap changes nothing, and it comes back", async () => {
  const r = rig();
  const id = r.add("Reach out to the plumber", Date.now() - 1000);
  await r.tick();
  assert.match(r.sent[0]!, /Reminder #1 · due/);
  assert.match(r.sent[0]!, /Reply "snooze 10m" \(or 1h, 3h, tomorrow, next week\) or "done"; after other messages add r1/);
  assert.equal(getReminder(r.db, id)!.status, "done");
  const s = await snoozeReminder(r.d, id, { preset: "1h" });
  assert.ok(s.ok && !s.already);
  const row = getReminder(r.db, id)!;
  assert.deepEqual([row.status, row.due_at, row.snoozed_until], ["pending", s.until, s.until]);
  assert.equal((r.db.prepare("SELECT COUNT(*) AS n FROM reminders").get() as { n: number }).n, 1, "no new reminder");
  r.later(5000);
  const again = await snoozeReminder(r.d, id, { preset: "1h" });
  assert.ok(again.ok && again.already && again.until === s.until, "the second tap keeps the first one's time");
  assert.equal(reminderViews(r.d, [id])[0]!.state, "snoozed");
  r.runOut(id);
  await r.tick();
  assert.match(r.sent[1]!, /Reminder #1 · due\nBack from a snooze\./);
  assert.equal(getReminder(r.db, id)!.snoozed_until, null);
  assert.deepEqual(doneReminder(r.d, id), { ok: true, id, already: false });
  assert.deepEqual(doneReminder(r.d, id), { ok: true, id, already: true });
  const late = await snoozeReminder(r.d, id, { preset: "1h" });
  assert.ok(!late.ok && /already done/.test(late.error));
});

test("repeating: snooze delays only this occurrence; the schedule stays, and the next one replaces a long snooze", async () => {
  const r = rig();
  const due = Date.now() - 1000;
  const id = r.add("Take the meds", due, "daily");
  await r.tick();
  const next = getReminder(r.db, id)!.due_at;
  assert.ok(next > Date.now());
  const s = await snoozeReminder(r.d, id, { preset: "3h" });
  assert.ok(s.ok && s.nextFirst === undefined);
  assert.deepEqual([getReminder(r.db, id)!.due_at, getReminder(r.db, id)!.status], [next, "pending"], "the repeat schedule is unchanged");
  r.runOut(id);
  await r.tick();
  assert.equal(r.sent.length, 2);
  assert.match(r.sent[1]!, /Back from a snooze/);
  const row = getReminder(r.db, id)!;
  assert.deepEqual([row.due_at, row.snoozed_until], [next, null], "after the snooze it repeats as before");
  // A week's snooze on a daily reminder: tomorrow's occurrence comes first and says so.
  const long = await snoozeReminder(r.d, id, { preset: "next-week" });
  assert.ok(long.ok && long.nextFirst === next);
  r.db.prepare("UPDATE reminders SET due_at = ? WHERE id = ?").run(Date.now() - 1000, id);
  await r.tick();
  assert.equal(getReminder(r.db, id)!.snoozed_until, null, "the newer occurrence replaced the snooze");
});

test("refusals: not gone off, cancelled, too old, an out-of-date card, a choice that isn't offered", async () => {
  const r = rig();
  const future = r.add("Later", Date.now() + 3600_000);
  assert.match((await snoozeReminder(r.d, future, { preset: "1h" }) as { error: string }).error, /hasn't gone off yet/);
  assert.match((await snoozeReminder(r.d, 99, { preset: "1h" }) as { error: string }).error, /no reminder #99/);
  const id = r.add("Daily", Date.now() - 1000, "daily");
  await r.tick();
  const card = Date.now();
  assert.match((await snoozeReminder(r.d, id, { preset: "2h" }) as { error: string }).error, /snooze for 10m, 1h, 3h, tomorrow, next week/);
  r.db.prepare("UPDATE reminders SET fired_at = ? WHERE id = ?").run(card + 86400_000, id); // it went off again a day later
  assert.match((await snoozeReminder(r.d, id, { preset: "1h" }, card) as { error: string }).error, /out of date/);
  r.later(8 * 86400_000 + 86400_000);
  const old = await snoozeReminder(r.d, id, { preset: "1h" });
  assert.ok(!old.ok && old.status === 410 && /set a new one/.test(old.error));
  r.db.prepare("UPDATE reminders SET status = 'cancelled' WHERE id = ?").run(id);
  assert.match((await snoozeReminder(r.d, id, { preset: "1h" }) as { error: string }).error, /was cancelled/);
  assert.equal(await reminderCommand(r.d, { action: "done" }, id), `Not done: reminder #${id} was cancelled.`);
});

/** A writable calendar holding these events, recording each update. */
function calendar(events: CalendarEvent[]) {
  const updates: { id: string; patch: EventPatch; notify: boolean }[] = [];
  const c: CalendarSource = {
    name: "personal", label: "Personal", writable: true,
    list: async (from, to) => events.filter((e) => Date.parse(e.start) >= +from && Date.parse(e.start) <= +to),
    get: async (id) => events.find((e) => e.id === id),
    update: async (id, patch, notify) => {
      updates.push({ id, patch, notify });
      const e = events.find((x) => x.id === id)!;
      Object.assign(e, { start: patch.start ?? e.start, end: patch.end ?? e.end });
      return "https://calendar.example/e";
    },
  };
  return { c, updates };
}

test("calendar: the reminder's own event moves with it, length kept; one with attendees or another title stays", async () => {
  const at = Math.floor((Date.now() - 1000) / 60_000) * 60_000;
  const ev = (id: string, title: string, attendees?: string[]): CalendarEvent => ({ calendar: "personal", id, title, start: isoWithOffset(at, TZ), end: isoWithOffset(at + 30 * 60_000, TZ), allDay: false, ...(attendees ? { attendees } : {}) });
  const { c, updates } = calendar([ev("a", "Standup", ["x@example.com"]), ev("b", "Dentist"), ev("c", "Renew the passport")]);
  const r = rig([c]);
  const id = r.add("Renew the passport", at);
  await r.tick();
  const s = await snoozeReminder(r.d, id, { preset: "1h" });
  assert.ok(s.ok && s.calendar === "moved");
  assert.deepEqual(updates, [{ id: "c", patch: { start: isoWithOffset(s.until, TZ), end: isoWithOffset(s.until + 30 * 60_000, TZ) }, notify: false }]);
  // Snoozed again before it comes back: the event is found where the first snooze put it.
  const t = await snoozeReminder(r.d, id, { preset: "3h" });
  assert.ok(t.ok && t.calendar === "moved" && updates[1]!.id === "c");
  assert.match(await reminderCommand(r.d, { action: "snooze", preset: "3h" }, id), /^Already snoozed reminder #\d+ until .*\.$/);
  // An event someone else is on never moves, even when it's the only one at that time.
  const other = calendar([ev("d", "Renew the passport", ["clerk@example.com"])]);
  const r2 = rig([other.c]);
  const id2 = r2.add("Renew the passport", at);
  await r2.tick();
  const u = await snoozeReminder(r2.d, id2, { preset: "1h" });
  assert.ok(u.ok && u.calendar === "none" && other.updates.length === 0);
});

test("the reply: a bare snooze answers the card just sent, and only that", async () => {
  const r = rig();
  const id = r.add("Water the plants", Date.now() - 1000);
  await r.tick();
  assert.equal(lastReminderCard(r.db), id);
  const said = await reminderCommand(r.d, parseReminderCommand("snooze 10m")!, lastReminderCard(r.db)!);
  assert.equal(said, `Snoozed reminder #${id} until ${formatTime(getReminder(r.db, id)!.snoozed_until!, TZ)}.`);
  r.log.add("mormo", "signal", "Something else", 0, [], "reply");
  assert.equal(lastReminderCard(r.db), undefined, "after another message, a bare snooze is conversation");
});

test("reminder_snooze: runs in the owner's turn, refused in any other", async () => {
  const r = rig();
  const id = r.add("Call the bank", Date.now() - 1000);
  await r.tick();
  const tool = TOOLS.find((t) => t.name === "reminder_snooze")!;
  const ctx = (turnKind: string) => ({ cfg: { timezone: TZ, own_calendars: ["personal"] } as unknown as Config, db: r.db, calendars: new Map(), now: () => Date.now(), turnKind }) as unknown as ToolCtx;
  await assert.rejects(tool.run({ id, preset: "1h" } as never, ctx("event")), /owner's own message/);
  const until = new Date(Date.now() + 2 * 3600_000).toISOString();
  const out = (await tool.run({ id, until } as never, ctx("owner"))) as { snoozed_until_local: string; calendar_event: string };
  assert.equal(out.snoozed_until_local, formatTime(Math.floor(Date.parse(until) / 60_000) * 60_000, TZ));
  assert.equal(out.calendar_event, "none");
});

type Reply = { status: number; body: Record<string, unknown> };
function call(chat: AppChat, path: string, body?: unknown, o: { origin?: string; method?: string } = {}): Promise<Reply> {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  Object.assign(req, { method: o.method ?? "POST", headers: { origin: o.origin ?? BASE, "content-type": "application/json", "sec-fetch-site": "same-origin" } });
  return new Promise((resolve) => {
    let status = 0;
    const res = { headersSent: false, writeHead: (s: number) => ((status = s), res), end: (b: string) => resolve({ status, body: JSON.parse(b) }) } as unknown as ServerResponse;
    void chat.handle(req, res, new URL(BASE + path), {}, "owner");
  });
}

test("app: the card carries its reminder; Snooze needs the app's origin, updates the card, and Done ends it", async () => {
  const r = rig();
  const id = r.add("Reach out to the landlord", Date.now() - 1000);
  await r.tick();
  const d = r.d as ReminderDeps & { db: DB };
  const chat = new AppChat({
    log: r.log, passkeys: { enrolled: 0 } as never, baseUrl: BASE, tz: TZ, pending: () => [], state: () => undefined, say: () => {}, approve: () => {}, decline: () => {},
    reminders: { views: (ids) => reminderViews(d, ids), snooze: (i, p, at) => snoozeReminder(d, i, { preset: p }, at), done: (i, at) => doneReminder(d, i, at) },
  });
  const m = await call(chat, "/app/chat/messages?after=0", undefined, { method: "GET" });
  const msg = (m.body.messages as { reminder?: number; at: number }[])[0]!;
  assert.equal(msg.reminder, id);
  assert.equal((m.body.reminders as { state: string }[])[0]!.state, "open");
  assert.equal((await call(chat, "/app/chat/reminder", { id, at: msg.at, action: "snooze", for: "1h" }, { origin: "https://evil.example" })).status, 403);
  const s = await call(chat, "/app/chat/reminder", { id, at: msg.at, action: "snooze", for: "1h" });
  assert.equal(s.status, 200);
  const v = s.body.reminder as { state: string; snoozedUntil: number };
  assert.equal(v.state, "snoozed");
  assert.equal(s.body.message, `Snoozed reminder #${id} until ${formatTime(v.snoozedUntil, TZ)}.`);
  const twice = await call(chat, "/app/chat/reminder", { id, at: msg.at, action: "snooze", for: "1h" });
  assert.equal((twice.body.reminder as { snoozedUntil: number }).snoozedUntil, v.snoozedUntil);
  assert.equal((await call(chat, "/app/chat/reminder", { id, at: msg.at, action: "done" })).status, 200);
  const after = await call(chat, "/app/chat/reminder", { id, at: msg.at, action: "snooze", for: "1h" });
  assert.equal(after.status, 409);
  assert.match(String(after.body.error), /already done/);
});
