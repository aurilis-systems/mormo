import { z } from "zod";
import type { DB } from "../db.js";

// The agenda: what Mormo has promised the owner to do later, what each promise waits on, and
// when it's due. It lives in SQLite so it survives session resets, restarts and deploys
// (docs/plans/proactive-loop-plan.md section 4). This is build 1: the store and its tools. Nothing
// here checks conditions, ticks or sends anything; later builds read this table.

export const AGENDA_SCHEMA = `
CREATE TABLE IF NOT EXISTS agenda (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  next_step TEXT NOT NULL,
  waits_on TEXT NOT NULL DEFAULT '[]',
  due_at INTEGER,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','ready','asked','done','dropped','stale')),
  source TEXT NOT NULL CHECK (source IN ('owner','code')),
  origin TEXT NOT NULL,
  asks INTEGER NOT NULL DEFAULT 0,
  asked_at INTEGER,
  snooze_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  close_reason TEXT
);
CREATE INDEX IF NOT EXISTS agenda_open ON agenda(status, due_at);
`;

/** Statuses still on the agenda; done and dropped are closed. */
export const OPEN_STATUSES = ["open", "ready", "asked", "stale"] as const;
export const CLOSED_STATUSES = ["done", "dropped"] as const;

/** Closed rows are kept this long, like followups, then housekeeping prunes them. */
export const AGENDA_KEEP_CLOSED_MS = 90 * 86400_000;

const BuildId = z.string().regex(/^\d{1,9}$/, "a self-edit number, digits only");

/**
 * What an item can wait on: only conditions code can check (plan section 4). Each object is
 * strict, so a free-text condition ("when Ana replies", {type:"text"}) fails to parse; such an
 * item gets a due_at instead and is asked about then.
 */
export const UNTIMED_CONDITIONS = [
  z.strictObject({ type: z.literal("ship"), id: BuildId }).describe("self-edit #id has shipped"),
  z.strictObject({ type: z.literal("build"), id: BuildId }).describe("self-edit #id's build is ready"),
  z.strictObject({ type: z.literal("approval"), batch: z.number().int().positive() }).describe("that approval batch completed"),
  z.strictObject({ type: z.literal("reply"), followup: z.number().int().positive() }).describe("that followup closed"),
  z
    .strictObject({ type: z.literal("booking"), kind: z.enum(["flight", "hotel", "car", "train", "other"]), by: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
    .describe("a booking of that kind exists, needed by that date"),
] as const;
export const Condition = z.discriminatedUnion("type", [
  ...UNTIMED_CONDITIONS,
  z.strictObject({ type: z.literal("time"), at: z.number().int().positive() }).describe("this time (ms since epoch) has passed"),
]);
export type Condition = z.infer<typeof Condition>;

export interface AgendaRow {
  id: number;
  title: string;
  next_step: string;
  waits_on: string;
  due_at: number | null;
  status: string;
  source: "owner" | "code";
  origin: string;
  asks: number;
  asked_at: number | null;
  snooze_until: number | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  close_reason: string | null;
}

/**
 * Turns where a promise to the owner is made: their own message, and the follow-up after
 * they approved something. Everything else (events, standing tasks, mail-woken runs, triage)
 * may have been steered by mail or web text, so it can't write or close items.
 */
export function canWriteAgenda(turnKind: string | undefined): boolean {
  return turnKind === "owner" || turnKind === "approval";
}

export interface NewItem {
  title: string;
  next_step: string;
  waits_on: Condition[];
  due_at: number | null;
  source: "owner" | "code";
  origin: string;
}

export function addItem(db: DB, item: NewItem, now: number): number {
  // Parse again here, so code callers get the same rule as the tool: typed conditions only.
  const waits = z.array(Condition).parse(item.waits_on);
  if (!waits.length && item.due_at === null) throw new Error("an item needs a condition code can check, a due time, or both");
  const r = db
    .prepare("INSERT INTO agenda(title, next_step, waits_on, due_at, source, origin, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
    .run(item.title, item.next_step, JSON.stringify(waits), item.due_at, item.source, item.origin, now, now);
  return Number(r.lastInsertRowid);
}

/** Open items (or every item, closed ones included), oldest first. */
export function listItems(db: DB, all = false): AgendaRow[] {
  const where = all ? "" : `WHERE status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(",")})`;
  return db.prepare(`SELECT * FROM agenda ${where} ORDER BY id`).all() as unknown as AgendaRow[];
}

export function closeItem(db: DB, id: number, status: (typeof CLOSED_STATUSES)[number], reason: string, now: number): void {
  const r = db
    .prepare(`UPDATE agenda SET status = ?, close_reason = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(",")})`)
    .run(status, reason, now, now, id);
  if (!r.changes) throw new Error(`no open agenda item ${id}`);
}

export function snoozeItem(db: DB, id: number, until: number, now: number): void {
  if (until <= now) throw new Error("snooze until a time in the future");
  const r = db
    .prepare(`UPDATE agenda SET snooze_until = ?, updated_at = ? WHERE id = ? AND status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(",")})`)
    .run(until, now, id);
  if (!r.changes) throw new Error(`no open agenda item ${id}`);
}

/** Housekeeping: drop items closed more than 90 days ago. Open items are never pruned. */
export function pruneAgenda(db: DB, now: number): number {
  const r = db
    .prepare(`DELETE FROM agenda WHERE status IN (${CLOSED_STATUSES.map((s) => `'${s}'`).join(",")}) AND closed_at < ?`)
    .run(now - AGENDA_KEEP_CLOSED_MS);
  return Number(r.changes);
}
