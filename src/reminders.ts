import type { DB } from "./db.js";
import type { CalendarSource } from "./integrations/calendar.js";
import { cardText, esc, type Card } from "./cards.js";
import { log } from "./log.js";
import { formatTime, isoWithOffset, partsIn, zonedToUtc, type Repeat } from "./time.js";

// Snoozing a reminder that has gone off, and marking it done (docs/app.md).
//
// The reminder card has Snooze (the configured choices, [reminders] snooze) and Done buttons in
// the app; Signal gets the same as typed replies ("snooze 1h", "done", "snooze 1h r12"), and the
// model gets reminder_snooze. A one-shot reminder is put back to pending at the new time under
// the same id. A repeating one keeps its schedule: the snooze is one extra firing of this
// occurrence (`snoozed_until`), dropped if the next regular occurrence goes off first, since that
// reminds the owner anyway.
//
// Every action is matched in code: the buttons go through AppChat's owner, origin and rate checks
// (no passkey: a snooze only delays a note to the owner), the typed forms through main.ts's handler
// before the model sees anything, and the tool runs only in a turn the owner directed. When the
// reminder has a calendar event at the same time (same start, a word of its title in common, no
// attendees, on one of the owner's own calendars), it moves too, through CalendarSource.update
// with notify off, checked again for attendees just before.

/** The default snooze choices; [reminders] snooze replaces them. Times are in the owner's zone. */
export const DEFAULT_SNOOZES = ["10m", "1h", "3h", "tomorrow 08:00", "next week 08:00"];

/** A fired reminder's snooze and Done work for a week; after that it's set up again, not snoozed. */
export const EXPIRE_MS = 7 * 86400_000;
/** A card older than its reminder's last firing by more than this is for an earlier occurrence. */
export const STALE_MS = 60_000;
/** Before this local hour the night still belongs to the day before: "tomorrow morning" at 00:30 is the one about to come. */
const NIGHT_ENDS = 4;
/** The furthest an exact snooze time may be. */
const MAX_AHEAD_MS = 366 * 86400_000;

export interface SnoozePreset {
  /** What the buttons send and replies type: "10m", "1h", "tomorrow", "next-week". */
  key: string;
  label: string;
  /** How a reply says it: "1h", "tomorrow", "next week". */
  typed: string;
  minutes?: number;
  /** For "tomorrow" and "next-week": the local time. */
  at?: { hour: number; minute: number };
}

/** "10 min", "an hour", "tomorrow morning", "next week" → the preset key; undefined if it isn't one. */
export function presetKey(word: string): string | undefined {
  const w = word.trim().toLowerCase().replace(/\s+/g, " ");
  const m = /^(\d{1,4}) ?(m|mins?|minutes?|h|hrs?|hours?)$/.exec(w);
  if (m) return Number(m[1]) > 0 ? `${Number(m[1])}${m[2]!.startsWith("m") ? "m" : "h"}` : undefined;
  if (/^an? hour$/.test(w)) return "1h";
  if (/^tomorrow( morning)?$/.test(w)) return "tomorrow";
  if (/^next ?week$|^next-week$/.test(w)) return "next-week";
  return undefined;
}

/** One configured choice ("1h", "tomorrow 08:00", "next week 08:00"), or undefined if it isn't one. */
export function parsePreset(s: string): SnoozePreset | undefined {
  const m = /^(.*?)(?:\s+(\d{1,2}):(\d{2}))?$/.exec(s.trim());
  const key = m && presetKey(m[1]!);
  if (!m || !key) return undefined;
  const hour = m[2] === undefined ? 8 : Number(m[2]), minute = m[3] === undefined ? 0 : Number(m[3]);
  if (hour > 23 || minute > 59) return undefined;
  const hhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  if (key === "tomorrow") return { key, label: `tomorrow ${hhmm}`, typed: "tomorrow", at: { hour, minute } };
  if (key === "next-week") return { key, label: `next week ${hhmm}`, typed: "next week", at: { hour, minute } };
  if (m[2] !== undefined) return undefined; // "1h 08:00" means nothing
  const n = Number(key.slice(0, -1));
  const minutes = key.endsWith("h") ? n * 60 : n;
  if (minutes > 30 * 24 * 60) return undefined;
  return { key, typed: key, minutes, label: key.endsWith("h") ? `${n} hour${n === 1 ? "" : "s"}` : `${n} min` };
}

/** The configured choices, in order; an unusable list (config is checked at startup) falls back to the defaults. */
export function presetsFrom(list: readonly string[] | undefined): SnoozePreset[] {
  const out = (list ?? DEFAULT_SNOOZES).map(parsePreset);
  return out.length && out.every(Boolean) && new Set(out.map((p) => p!.key)).size === out.length ? (out as SnoozePreset[]) : DEFAULT_SNOOZES.map((s) => parsePreset(s)!);
}

/**
 * When a snooze ends: minutes from now, or the preset's local time tomorrow or a week from today,
 * in `tz` (zonedToUtc keeps the wall-clock time across DST). Before 04:00 "today" is still the day
 * before, so "tomorrow" at 00:30 is this morning and "next week" is a week from the day just ended.
 */
export function presetUntil(p: SnoozePreset, now: number, tz: string): number {
  if (p.minutes !== undefined) return now + p.minutes * 60_000;
  const l = partsIn(now, tz);
  const day = (l.hour < NIGHT_ENDS ? l.day - 1 : l.day) + (p.key === "next-week" ? 7 : 1);
  const t = zonedToUtc(l.year, l.month, day, p.at!.hour, p.at!.minute, tz);
  return t > now ? t : zonedToUtc(l.year, l.month, day + 1, p.at!.hour, p.at!.minute, tz);
}

export interface ReminderRow {
  id: number;
  text: string;
  due_at: number;
  repeat: Repeat | null;
  status: "pending" | "done" | "cancelled";
  /** When the latest occurrence went off. */
  fired_at: number | null;
  /** The time that occurrence was for: where its calendar event is, until a snooze moves it. */
  fired_due: number | null;
  snoozed_until: number | null;
  /** The choice the snooze was made with, so a second tap of it changes nothing. */
  snooze_choice: string | null;
  /** When the owner marked the latest occurrence done. */
  dismissed_at: number | null;
}

export function getReminder(db: DB, id: number): ReminderRow | undefined {
  return db.prepare("SELECT id, text, due_at, repeat, status, fired_at, fired_due, snoozed_until, snooze_choice, dismissed_at FROM reminders WHERE id = ?").get(id) as never;
}

export type ReminderState = "scheduled" | "open" | "snoozed" | "done" | "cancelled" | "expired";

/** Where a reminder's latest occurrence stands. */
export function stateOf(r: ReminderRow, now: number): ReminderState {
  if (r.status === "cancelled") return "cancelled";
  if (r.fired_at === null) return "scheduled";
  if (r.dismissed_at !== null) return "done";
  if (r.snoozed_until !== null) return "snoozed";
  return now - r.fired_at > EXPIRE_MS ? "expired" : "open";
}

export interface Refusal {
  ok: false;
  error: string;
  status: number;
}

const no = (status: number, error: string): Refusal => ({ ok: false, status, error });

/** Why the reminder's latest occurrence can't be acted on, or undefined. `at`: when the card asked about was sent. */
function refuse(r: ReminderRow | undefined, id: number, now: number, tz: string, at?: number): Refusal | undefined {
  if (!r) return no(404, `there's no reminder #${id}`);
  if (r.status === "cancelled") return no(409, `reminder #${id} was cancelled`);
  // A one-shot that went off before snoozing existed has no firing on record: set it up again.
  if (r.fired_at === null) return no(409, r.status === "done" ? `reminder #${id} went off too long ago; set a new one instead` : `reminder #${id} hasn't gone off yet; it's due ${formatTime(r.due_at, tz)}`);
  if (at !== undefined && r.fired_at > at + STALE_MS) return no(409, `that card is out of date: reminder #${id} went off again ${formatTime(r.fired_at, tz)}`);
  return undefined;
}

export interface ReminderDeps {
  db: DB;
  tz: string;
  presets: SnoozePreset[];
  /** The owner's own writable calendars, where a reminder's event may be. Empty: nothing moves. */
  calendars: CalendarSource[];
  now: () => number;
}

export type SnoozeAsk = { preset: string } | { until: number };

export interface Snoozed {
  ok: true;
  id: number;
  until: number;
  /** The same choice again: nothing changed. */
  already: boolean;
  calendar: "moved" | "none" | "failed";
  /** A repeating reminder's next regular occurrence, when it comes before the snooze ends and replaces it. */
  nextFirst?: number;
}

/**
 * Snooze a reminder's latest occurrence, if it went off, isn't done or cancelled and is under a
 * week old (or already snoozed). A second identical ask returns the first one's result.
 */
export async function snoozeReminder(d: ReminderDeps, id: number, ask: SnoozeAsk, at?: number): Promise<Snoozed | Refusal> {
  const now = d.now();
  const r = getReminder(d.db, id);
  const bad = refuse(r, id, now, d.tz, at);
  if (bad) return bad;
  const state = stateOf(r!, now);
  if (state === "done") return no(409, `reminder #${id} is already done`);
  if (state === "expired") return no(410, `reminder #${id} went off more than a week ago; set a new one instead`);
  let until: number, choice: string;
  if ("preset" in ask) {
    const p = d.presets.find((x) => x.key === presetKey(ask.preset) || x.key === ask.preset);
    if (!p) return no(400, `snooze for ${d.presets.map((x) => x.typed).join(", ")}`);
    until = presetUntil(p, now, d.tz);
    choice = p.key;
  } else {
    until = Math.floor(ask.until / 60_000) * 60_000;
    if (!Number.isFinite(until) || until <= now) return no(400, "that time has already passed");
    if (until > now + MAX_AHEAD_MS) return no(400, "that's more than a year away; set a new reminder instead");
    choice = `at ${until}`;
  }
  const row = r!;
  // A second tap of the same choice (a double tap, a retried request) is the first one again,
  // not a snooze from a few seconds later.
  if (row.snoozed_until !== null && row.snooze_choice === choice) return { ok: true, id, until: row.snoozed_until, already: true, calendar: "none" };
  const from = row.snoozed_until ?? row.fired_due ?? row.due_at;
  // Conditional on the state read, so two taps at once can't both move the calendar event.
  const changed = row.repeat
    ? d.db.prepare("UPDATE reminders SET snoozed_until = ?, snooze_choice = ? WHERE id = ? AND status = 'pending' AND fired_at = ? AND snoozed_until IS ?").run(until, choice, id, row.fired_at, row.snoozed_until).changes
    : d.db
        .prepare("UPDATE reminders SET status = 'pending', due_at = ?, snoozed_until = ?, snooze_choice = ? WHERE id = ? AND status = ? AND fired_at = ? AND snoozed_until IS ? AND dismissed_at IS NULL")
        .run(until, until, choice, id, row.status, row.fired_at, row.snoozed_until).changes;
  if (changed !== 1) {
    const again = getReminder(d.db, id);
    if (again?.snoozed_until !== null && again?.snooze_choice === choice) return { ok: true, id, until: again.snoozed_until, already: true, calendar: "none" };
    return no(409, `reminder #${id} changed meanwhile; try again`);
  }
  log.info("reminder: snoozed", { id, until });
  const calendar = await moveEvent(d.calendars, d.tz, row.text, from, until);
  return { ok: true, id, until, already: false, calendar, ...(row.repeat && row.due_at <= until ? { nextFirst: row.due_at } : {}) };
}

/** Mark the latest occurrence done: any snooze of it is dropped. Done twice is still done. */
export function doneReminder(d: ReminderDeps, id: number, at?: number): { ok: true; id: number; already: boolean } | Refusal {
  const r = getReminder(d.db, id);
  const bad = refuse(r, id, d.now(), d.tz, at);
  if (bad) return bad;
  if (r!.dismissed_at !== null) return { ok: true, id, already: true };
  d.db
    .prepare("UPDATE reminders SET dismissed_at = ?, snoozed_until = NULL, snooze_choice = NULL, status = CASE WHEN repeat IS NULL THEN 'done' ELSE status END WHERE id = ? AND fired_at = ? AND dismissed_at IS NULL")
    .run(d.now(), id, r!.fired_at);
  log.info("reminder: done", { id });
  return { ok: true, id, already: false };
}

// Words too common to tie a calendar event to a reminder.
const STOP = new Set(["the", "and", "for", "with", "about", "from", "that", "this", "remind", "reminder", "call", "check", "meeting", "event"]);
const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}']*/gu) ?? []).filter((w) => w.length >= 3 && !STOP.has(w)));

/**
 * Move the reminder's calendar event, if it has one: a timed event on one of the owner's own
 * calendars starting at `from`, with no attendees and a word of its title in the reminder's
 * text (the most shared words win). Its length is kept. An event that gained attendees since
 * the list isn't moved, so nobody is ever emailed.
 */
export async function moveEvent(calendars: CalendarSource[], tz: string, text: string, from: number, to: number): Promise<"moved" | "none" | "failed"> {
  const want = words(text);
  let best: { c: CalendarSource; id: string; start: string; end: string; score: number } | undefined;
  let failed = false;
  for (const c of calendars) {
    if (!c.writable || !c.update) continue;
    try {
      for (const ev of await c.list(new Date(from - 60_000), new Date(from + 60_000))) {
        if (ev.allDay || ev.attendees?.length || Math.abs(Date.parse(ev.start) - from) >= 60_000) continue;
        const score = [...words(ev.title)].filter((w) => want.has(w)).length;
        if (score > 0 && (!best || score > best.score)) best = { c, id: ev.id, start: ev.start, end: ev.end, score };
      }
    } catch (e) {
      failed = true;
      log.warn("reminder: couldn't list a calendar for the snooze", { calendar: c.name, error: String(e).slice(0, 200) });
    }
  }
  if (!best) return failed ? "failed" : "none";
  try {
    const now = best.c.get ? await best.c.get(best.id) : undefined;
    if (best.c.get && (!now || now.attendees?.length)) return "none";
    const length = Math.max(0, Date.parse(best.end) - Date.parse(best.start));
    await best.c.update!(best.id, { start: isoWithOffset(to, tz), end: isoWithOffset(to + length, tz) }, false);
    log.info("reminder: moved its calendar event", { calendar: best.c.name });
    return "moved";
  } catch (e) {
    log.warn("reminder: couldn't move its calendar event", { calendar: best.c.name, error: String(e).slice(0, 200) });
    return "failed";
  }
}

/** The owner's own writable calendars, from the configured names. */
export function ownCalendars(names: readonly string[] | undefined, all: Map<string, CalendarSource> | CalendarSource[]): CalendarSource[] {
  const list = all instanceof Map ? [...all.values()] : all;
  return list.filter((c) => c.writable && (names ?? []).includes(c.name));
}

/** The line that says how a snooze went, for a reply, the panel and the tool. */
export function snoozedText(s: Snoozed, tz: string): string {
  return [
    `${s.already ? "Already snoozed" : "Snoozed"} reminder #${s.id} until ${formatTime(s.until, tz)}.`,
    s.calendar === "moved" ? "Its calendar event moved too." : s.calendar === "failed" ? "Its calendar event couldn't be checked or moved; it's still at the old time." : "",
    s.nextFirst ? `Its next regular reminder, ${formatTime(s.nextFirst, tz)}, comes first and replaces the snooze.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** A reminder's card as it goes off. Signal has no buttons, so the card says what to reply. */
export function reminderCard(r: { id: number; text: string }, at: number, o: { late: boolean; snoozed: boolean; presets: SnoozePreset[] }, tz: string): string {
  const [first, ...rest] = r.text.trim().split(/\r?\n/); // a list keeps its lines, under the first as the title
  const [one, ...others] = o.presets.map((p) => p.typed);
  const c: Card = {
    title: `⏰ ${first}`,
    body: rest.map(esc).join("\n"),
    kind: `Reminder #${r.id}`,
    status: o.late ? "late" : "due",
    summary: o.late ? "Late: Mormo was offline when it was due." : o.snoozed ? "Back from a snooze." : undefined,
    at,
    action: `Reply "snooze ${one}"${others.length ? ` (or ${others.join(", ")})` : ""} or "done"; after other messages add r${r.id}, as in "snooze ${one} r${r.id}".`,
  };
  return cardText(c, tz);
}

export type ReminderCommand = { action: "snooze"; preset: string; id?: number } | { action: "done"; id?: number };

const WHICH = String.raw`(?:\s+(?:r|reminder\s*#?)(\d+))?`;
const SNOOZE_CMD = new RegExp(String.raw`^\s*snooze\s+(.+?)${WHICH}\s*[.!]?\s*$`, "i");
const DONE_CMD = new RegExp(String.raw`^\s*done${WHICH}\s*[.!]?\s*$`, "i");

/**
 * "snooze 1h", "snooze tomorrow r12", "done", "done reminder 12". Without a number the reminder
 * is the one whose card was Mormo's last message (main.ts decides). Alerts keep "#12"
 * (src/alerts/actions.ts), so "snooze 1h #12" isn't read here. Anything else is conversation.
 */
export function parseReminderCommand(text: string): ReminderCommand | undefined {
  const d = DONE_CMD.exec(text);
  if (d) return { action: "done", ...(d[1] ? { id: Number(d[1]) } : {}) };
  const s = SNOOZE_CMD.exec(text);
  const preset = s && presetKey(s[1]!);
  return preset ? { action: "snooze", preset, ...(s![2] ? { id: Number(s![2]) } : {}) } : undefined;
}

/**
 * The reminder whose card was Mormo's last message (chat_log holds every outbound text, on every
 * channel): what a bare "snooze 1h" or "done" is about. After anything else, they're conversation.
 */
export function lastReminderCard(db: DB): number | undefined {
  const r = db.prepare("SELECT kind, text FROM chat_log WHERE role = 'mormo' ORDER BY id DESC LIMIT 1").get() as { kind: string | null; text: string } | undefined;
  const m = r?.kind === "reminder" ? /^Reminder #(\d+) · /m.exec(r.text) : null;
  return m ? Number(m[1]) : undefined;
}

/** A typed command's answer, for Signal and the app alike. */
export async function reminderCommand(d: ReminderDeps, c: ReminderCommand, id: number): Promise<string> {
  if (c.action === "done") {
    const r = doneReminder(d, id);
    return r.ok ? `Reminder #${id} ${r.already ? "was already" : "is"} done.` : `Not done: ${r.error}.`;
  }
  const r = await snoozeReminder(d, id, { preset: c.preset });
  return r.ok ? snoozedText(r, d.tz) : `Not snoozed: ${r.error}.`;
}

/** The reminder as the app's card needs it: how it stands and the snooze choices. */
export interface ReminderView {
  id: number;
  state: ReminderState;
  firedAt?: number;
  snoozedUntil?: number;
  doneAt?: number;
  snooze: { key: string; label: string }[];
}

/** Reminders that went off and still want an answer, newest first. */
export function openReminders(db: DB, now: number, max = 20): { id: number; text: string; fired_at: number }[] {
  return db
    .prepare("SELECT id, text, fired_at FROM reminders WHERE status != 'cancelled' AND fired_at > ? AND dismissed_at IS NULL AND snoozed_until IS NULL ORDER BY fired_at DESC LIMIT ?")
    .all(now - EXPIRE_MS, max) as unknown as { id: number; text: string; fired_at: number }[];
}

export function reminderViews(d: Pick<ReminderDeps, "db" | "presets" | "now">, ids: number[]): ReminderView[] {
  const snooze = d.presets.map((p) => ({ key: p.key, label: p.label }));
  return [...new Set(ids)].flatMap((id) => {
    const r = getReminder(d.db, id);
    if (!r) return [];
    return [{ id, state: stateOf(r, d.now()), ...(r.fired_at !== null ? { firedAt: r.fired_at } : {}), ...(r.snoozed_until !== null ? { snoozedUntil: r.snoozed_until } : {}), ...(r.dismissed_at !== null ? { doneAt: r.dismissed_at } : {}), snooze }];
  });
}
