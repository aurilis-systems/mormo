import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { formatLocal } from "../time.js";

interface InviteRow {
  id: number;
  uid: string;
  account: string;
  method: string;
  summary: string;
  start: string;
  end: string;
  all_day: number;
  location: string | null;
  organizer: string | null;
  recurring: number;
  conflicts: string;
  status: string;
  calendar: string | null;
  event_ref: string | null;
}

function writableCalendar(ctx: ToolCtx, name?: string) {
  const cals = [...ctx.calendars.entries()].filter(([, c]) => c.writable && c.create);
  const pick = name ? cals.find(([n]) => n === name) : cals[0];
  if (!pick) throw new Error(name ? `calendar ${name} isn't writable` : "no writable calendar");
  return { name: pick[0], cal: pick[1] };
}

const invitesList = defineTool({
  readsPrivateData: true,
  name: "invites_list",
  description:
    "Meeting invites that arrived by email (from .ics attachments): what, when, organizer, conflicts with the owner's calendar, and status (new = not acted on, added, ignored, cancelled, updated = changed after being added). Use for 'any invites?', briefs, and before adding one.",
  input: z.object({ include_handled: z.boolean().default(false) }),
  async run(i, ctx) {
    const rows = ctx.db
      .prepare(
        `SELECT * FROM invites WHERE method = 'REQUEST' AND end > ? ${i.include_handled ? "" : "AND status IN ('new','updated')"}
         AND id IN (SELECT MAX(id) FROM invites GROUP BY uid) ORDER BY start LIMIT 50`,
      )
      .all(new Date(ctx.now()).toISOString()) as unknown as InviteRow[];
    return untrusted(
      "invites",
      rows.map((r) => ({
        id: r.id,
        summary: r.summary,
        when: r.all_day ? `${r.start.slice(0, 10)} (all day)` : `${formatLocal(Date.parse(r.start), ctx.cfg.timezone)} → ${formatLocal(Date.parse(r.end), ctx.cfg.timezone).slice(-9)}`,
        location: r.location,
        organizer: r.organizer,
        recurring: !!r.recurring,
        conflicts: JSON.parse(r.conflicts),
        status: r.status,
      })),
    );
  },
});

const inviteAdd = defineTool({
  name: "invite_add",
  description:
    "Put an emailed invite on the owner's calendar, by its id from invites_list. It's copied without attendees, so nothing is sent to anyone (no RSVP). Only when the owner asks. For a recurring invite this adds the first occurrence; say so.",
  input: z.object({ id: z.number().int(), calendar: z.string().optional() }),
  async run(i, ctx) {
    const r = ctx.db.prepare("SELECT * FROM invites WHERE id = ?").get(i.id) as unknown as InviteRow | undefined;
    if (!r || r.method !== "REQUEST") throw new Error(`no invite ${i.id}`);
    const { name, cal } = writableCalendar(ctx, i.calendar);
    const ref = await cal.create!({
      title: r.summary,
      start: r.start,
      end: r.end,
      location: r.location ?? undefined,
      description: `Added by Mormo from an emailed invite${r.organizer ? ` from ${r.organizer}` : ""}. RSVP to the organizer separately.`,
    });
    ctx.db.prepare("UPDATE invites SET status = 'added', calendar = ?, event_ref = ? WHERE uid = ?").run(name, ref, r.uid);
    return { added: r.summary, calendar: name, link: ref, recurring: !!r.recurring };
  },
});

const inviteIgnore = defineTool({
  name: "invite_ignore",
  description: "Mark an emailed invite as handled without adding it (the owner declined or will deal with it), so it stops appearing in briefs.",
  input: z.object({ id: z.number().int() }),
  async run(i, ctx) {
    const r = ctx.db.prepare("SELECT uid FROM invites WHERE id = ?").get(i.id) as { uid: string } | undefined;
    if (!r) throw new Error(`no invite ${i.id}`);
    ctx.db.prepare("UPDATE invites SET status = 'ignored' WHERE uid = ? AND status IN ('new','updated')").run(r.uid);
    return { ignored: i.id };
  },
});

export const INVITE_TOOLS: ToolDef[] = [invitesList, inviteAdd, inviteIgnore] as ToolDef[];
