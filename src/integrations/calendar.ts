import ical, { type CalendarResponse, type VEvent, type ParameterValue } from "node-ical";
import { type Config, type IcsCalendarConfig, readSecret } from "../config.js";

export interface CalendarEvent {
  calendar: string;
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  attendees?: string[];
  myStatus?: string;
  link?: string;
  description?: string;
}

export interface NewEvent {
  title: string;
  /** ISO date-time, or YYYY-MM-DD with allDay (end is the day after the last day). */
  start: string;
  end: string;
  allDay?: boolean;
  /** IANA zone the times are in, so the event shows correctly wherever the owner is. */
  timeZone?: string;
  description?: string;
  location?: string;
  attendees?: string[];
}

/** Fields to change on an existing event; anything left out stays as it is. */
export interface EventPatch {
  title?: string;
  /** ISO date-time with offset, or YYYY-MM-DD for an all-day event (end is the day after the last day). */
  start?: string;
  end?: string;
  location?: string;
  description?: string;
}

export interface CalendarSource {
  readonly name: string;
  readonly label: string;
  readonly writable: boolean;
  list(from: Date, to: Date): Promise<CalendarEvent[]>;
  create?(ev: NewEvent): Promise<string>;
  /** Create and return the event's id too, so it can be removed later. */
  insert?(ev: NewEvent): Promise<{ id: string; link: string }>;
  /** One event by id, or undefined when the calendar has no such event. */
  get?(id: string): Promise<CalendarEvent | undefined>;
  /** Patch an event and return its link. notify: Google emails the attendees about the change. */
  update?(id: string, patch: EventPatch, notify: boolean): Promise<string>;
  /** notify: Google sends the attendees a cancellation. Off by default: Mormo's own booking events have none. */
  remove?(id: string, notify?: boolean): Promise<void>;
}

/**
 * Read-only calendar from a secret ICS link. Proton Calendar has no API or CalDAV,
 * but each calendar can be shared "with anyone with the link", which yields an ICS
 * feed. Treat that URL like a password.
 */
export class IcsCalendar implements CalendarSource {
  readonly writable = false;
  readonly name: string;
  readonly label: string;
  private url: string;
  private cache: { at: number; data: CalendarResponse } | undefined;

  constructor(cfg: Config, c: IcsCalendarConfig) {
    this.name = c.name;
    this.label = c.label || c.name;
    this.url = readSecret(cfg, c.url_file);
    if (!this.url.startsWith("https://")) throw new Error(`ics ${c.name}: URL must be https`);
  }

  private async load(): Promise<CalendarResponse> {
    if (this.cache && Date.now() - this.cache.at < 5 * 60_000) return this.cache.data;
    const data = await ical.async.fromURL(this.url);
    this.cache = { at: Date.now(), data };
    return data;
  }

  async list(from: Date, to: Date): Promise<CalendarEvent[]> {
    const data = await this.load();
    const text = (v: ParameterValue | undefined) =>
      v === undefined ? undefined : typeof v === "string" ? v : String((v as { val?: unknown }).val ?? v);
    const out: CalendarEvent[] = [];
    for (const comp of Object.values(data)) {
      if (!comp || typeof comp !== "object" || (comp as { type?: string }).type !== "VEVENT") continue;
      const ev = comp as VEvent;
      for (const inst of ical.expandRecurringEvent(ev, { from, to, expandOngoing: true })) {
        const start = new Date(inst.start), end = new Date(inst.end ?? inst.start);
        out.push({
          calendar: this.name,
          id: `${ev.uid}@${start.toISOString()}`,
          title: text(inst.summary) ?? "(no title)",
          start: inst.isFullDay ? start.toISOString().slice(0, 10) : start.toISOString(),
          end: inst.isFullDay ? end.toISOString().slice(0, 10) : end.toISOString(),
          allDay: inst.isFullDay,
          location: text(inst.event.location),
          description: text(inst.event.description),
        });
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start));
  }
}
