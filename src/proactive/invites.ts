import ical, { type ParameterValue, type VEvent } from "node-ical";
import type { DB } from "../db.js";
import type { MailAccount, MailMessage } from "../integrations/mail.js";
import type { CalendarEvent, CalendarSource } from "../integrations/calendar.js";
import type { Alerts } from "../alerts/alerts.js";
import { formatTime } from "../time.js";
import { log } from "../log.js";

// Meeting invites that arrive by email (an .ics attachment with METHOD REQUEST, or
// CANCEL for cancellations). Mormo parses them, checks the owner's calendars for
// conflicts, and offers to add them. Adding copies the event to the owner's own
// calendar without attendees, so nothing is sent to anyone. RSVPs to the organizer
// would be outbound mail and aren't done here.

export const INVITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL,
  sequence INTEGER NOT NULL DEFAULT 0,
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  method TEXT NOT NULL,
  summary TEXT NOT NULL,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  location TEXT,
  organizer TEXT,
  recurring INTEGER NOT NULL DEFAULT 0,
  conflicts TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','added','ignored','cancelled','updated')),
  calendar TEXT,
  event_ref TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (uid, sequence, method)
);
CREATE INDEX IF NOT EXISTS invites_uid ON invites(uid);
`;

export interface ParsedInvite {
  method: string;
  uid: string;
  sequence: number;
  summary: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string;
  organizer?: string;
  recurring: boolean;
}

const text = (v: ParameterValue | undefined): string | undefined =>
  v === undefined ? undefined : typeof v === "string" ? v : String((v as { val?: unknown }).val ?? v);

/** Organizer as "Name <email>" or the address, from a mailto: value with an optional CN. */
function organizerOf(ev: VEvent): string | undefined {
  const o = ev.organizer as unknown;
  if (!o) return undefined;
  const val = typeof o === "string" ? o : String((o as { val?: string }).val ?? "");
  const cn = typeof o === "object" ? (o as { params?: { CN?: string } }).params?.CN : undefined;
  const email = val.replace(/^mailto:/i, "");
  return (cn ? `${cn} <${email}>` : email).slice(0, 160);
}

export function parseInvites(ics: string): ParsedInvite[] {
  const data = ical.sync.parseICS(ics);
  const method = String((data.vcalendar as { method?: string } | undefined)?.method ?? /^METHOD:(\w+)/m.exec(ics)?.[1] ?? "PUBLISH").toUpperCase();
  const out: ParsedInvite[] = [];
  for (const comp of Object.values(data)) {
    if (!comp || typeof comp !== "object" || (comp as { type?: string }).type !== "VEVENT") continue;
    const ev = comp as VEvent;
    if (!ev.uid || !ev.start) continue;
    const start = new Date(ev.start);
    const end = ev.end ? new Date(ev.end) : new Date(+start + 3600_000);
    out.push({
      method,
      uid: String(ev.uid).slice(0, 300),
      sequence: Number((ev as { sequence?: string | number }).sequence ?? 0) || 0,
      summary: (text(ev.summary) ?? "(no title)").replace(/[\u0000-\u001f]/g, " ").slice(0, 200),
      start,
      end,
      allDay: (ev.start as Date & { dateOnly?: boolean }).dateOnly === true || ev.datetype === "date",
      location: text(ev.location)?.slice(0, 200),
      organizer: organizerOf(ev),
      recurring: !!ev.rrule,
    });
  }
  return out;
}

function looksLikeIcs(contentType: string, filename: string): boolean {
  return /text\/calendar|application\/ics/i.test(contentType) || /\.ics$/i.test(filename);
}

export interface InviteDeps {
  db: DB;
  calendars: CalendarSource[];
  alerts?: Alerts;
  timezone: string;
}

async function conflicts(deps: InviteDeps, inv: ParsedInvite): Promise<string[]> {
  if (inv.allDay) return [];
  const out: string[] = [];
  for (const c of deps.calendars) {
    let evs: CalendarEvent[] = [];
    try {
      evs = await c.list(inv.start, inv.end);
    } catch {
      continue;
    }
    for (const e of evs) {
      if (e.allDay || e.title === inv.summary) continue;
      if (Date.parse(e.start) < +inv.end && Date.parse(e.end) > +inv.start) out.push(`${e.title} (${formatTime(Date.parse(e.start), deps.timezone)})`);
    }
  }
  return out.slice(0, 5);
}

/** Look at one newly arrived message for invites. Returns how many were recorded. */
export async function processMessage(deps: InviteDeps, acct: MailAccount, m: MailMessage): Promise<number> {
  const atts = (m.attachments ?? []).filter((a) => looksLikeIcs(a.contentType, a.filename) && a.size < 512 * 1024);
  let n = 0;
  for (const a of atts) {
    let invites: ParsedInvite[];
    try {
      const data = await acct.attachment(m.id, a.index);
      invites = parseInvites(data.data.toString("utf8"));
    } catch (e) {
      log.warn("invites: unreadable calendar attachment", { error: String(e).slice(0, 120) });
      continue;
    }
    for (const inv of invites) {
      if (+inv.end < Date.now()) continue; // already over
      const prior = deps.db.prepare("SELECT id, status, calendar, event_ref, sequence FROM invites WHERE uid = ? ORDER BY sequence DESC, id DESC LIMIT 1").get(inv.uid) as
        | { id: number; status: string; calendar: string | null; event_ref: string | null; sequence: number }
        | undefined;
      if (prior && prior.sequence > inv.sequence) continue; // an older copy
      const clash = inv.method === "CANCEL" ? [] : await conflicts(deps, inv);
      const r = deps.db
        .prepare(
          `INSERT OR IGNORE INTO invites(uid, sequence, account, message_id, method, summary, start, end, all_day, location, organizer, recurring, conflicts, status, created_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          inv.uid,
          inv.sequence,
          acct.name,
          m.id,
          inv.method,
          inv.summary,
          inv.start.toISOString(),
          inv.end.toISOString(),
          inv.allDay ? 1 : 0,
          inv.location ?? null,
          inv.organizer ?? null,
          inv.recurring ? 1 : 0,
          JSON.stringify(clash),
          inv.method === "CANCEL" ? "cancelled" : prior?.status === "added" ? "updated" : "new",
          Date.now(),
        );
      if (!r.changes) continue;
      n++;
      const when = inv.allDay ? `${inv.start.toISOString().slice(0, 10)} (all day)` : `${formatTime(+inv.start, deps.timezone)} to ${formatTime(+inv.end, deps.timezone)}`;
      const who = inv.organizer?.replace(/\s*<[^>]+>/, "") ?? "someone";
      if (inv.method === "CANCEL") {
        if (prior)
          await deps.alerts?.raise({
            source: "invites",
            key: `invite-cancel:${inv.uid}:${inv.sequence}`,
            severity: "notify",
            title: `📅 Cancelled: ${inv.summary}`,
            detail: `${who} cancelled ${when}.${prior.status === "added" ? " It's still on your calendar; ask me to remove it." : ""}`, action: prior.status === "added" ? "It's still on your calendar; ask me to remove it." : undefined,
          });
        continue;
      }
      if (inv.method !== "REQUEST") continue; // PUBLISH/REPLY: recorded, no ping
      await deps.alerts?.raise({
        source: "invites",
        key: `invite:${inv.uid}:${inv.sequence}`,
        severity: "notify",
        title: `📅 ${prior?.status === "added" ? "Updated" : "Invite"}: ${inv.summary}`,
        detail:
          `From ${who}, ${when}${inv.location ? ` at ${inv.location}` : ""}${inv.recurring ? " (recurring)" : ""}.` +
          (clash.length ? ` Conflicts with ${clash.join(", ")}.` : " No conflicts.") +
          (prior?.status === "added" ? " Want me to update your calendar?" : " Want it on your calendar?"),
        action: (clash.length ? `Conflicts with ${clash.join(", ")}.` : "No conflicts.") + (prior?.status === "added" ? " Want me to update your calendar?" : " Want it on your calendar?"),
      });
    }
  }
  return n;
}
