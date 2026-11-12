import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";
import { addEvents, type Extracted } from "../proactive/bookings.js";

const bookingsList = defineTool({
  name: "bookings_list",
  description:
    "Travel bookings Mormo found in email (flights, hotels, cars, trains) and what it did with each: added to the calendar, waiting for the owner (unknown sender), replaced by a change, cancelled. Mormo adds confirmations from known airlines, hotels and agencies to the calendar on its own as mail arrives.",
  input: z.object({ include_past: z.boolean().default(false) }),
  readsPrivateData: true,
  async run(i, ctx) {
    const rows = ctx.db.prepare("SELECT id, kind, provider, confirmation, status, state, events, sender, created_at FROM bookings ORDER BY id DESC LIMIT 40").all() as { events: string; created_at: number }[];
    return untrusted(
      "bookings",
      rows
        .map((r) => ({ ...r, events: (JSON.parse(r.events) as { events?: unknown[] }).events ?? [] }))
        .filter((r) => i.include_past || Date.now() - r.created_at < 120 * 86400_000),
    );
  },
});

const bookingAdd = defineTool({
  name: "booking_add",
  description: "Add a booking Mormo held back (from a sender it didn't recognise) to the calendar, once the owner says it's real. Needs their approval.",
  input: z.object({ id: z.number().int() }),
  confirm: (i, ctx) => {
    const r = ctx.db.prepare("SELECT provider, confirmation, events, sender FROM bookings WHERE id = ? AND state = 'pending'").get(i.id) as { provider: string; confirmation: string; events: string; sender: string } | undefined;
    if (!r) return `Add booking ${i.id} to the calendar (not found: this will fail).`;
    const x = JSON.parse(r.events) as Extracted;
    return `Add to your calendar: ${r.provider}${r.confirmation ? ` (${r.confirmation})` : ""}, from ${r.sender}\n${x.events.map((e) => `- ${e.title}: ${e.start} → ${e.end}`).join("\n")}`;
  },
  async run(i, ctx) {
    const r = ctx.db.prepare("SELECT events, sender FROM bookings WHERE id = ? AND state = 'pending'").get(i.id) as { events: string; sender: string } | undefined;
    if (!r) throw new Error("no booking waiting with that id");
    const added = await addEvents({ cfg: ctx.cfg, db: ctx.db, calendars: [...ctx.calendars.values()], timezone: ctx.cfg.timezone }, JSON.parse(r.events) as Extracted, r.sender);
    ctx.db.prepare("UPDATE bookings SET state = 'added', calendar = ?, event_ids = ? WHERE id = ?").run(added.calendar, JSON.stringify(added.ids), i.id);
    return { added: added.ids.length, calendar: added.calendar };
  },
});

export const BOOKING_TOOLS: ToolDef[] = [bookingsList, bookingAdd] as ToolDef[];
