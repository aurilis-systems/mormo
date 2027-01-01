// Wall-clock helpers for one fixed IANA zone, without a date library, and the one format
// every owner-facing time is shown in (formatTime, at the end). Nothing else in src/ formats
// times for the owner; test/time.test.ts checks that.

interface Parts { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number }

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function partsIn(ms: number, tz: string): Parts {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return {
    year: +p.year!,
    month: +p.month!,
    day: +p.day!,
    hour: +p.hour!,
    minute: +p.minute!,
    second: +p.second!,
    weekday: WEEKDAYS.indexOf(p.weekday!),
  };
}

/** UTC ms for a wall-clock time in `tz`. Months may overflow (13 → next January). */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 3; i++) {
    const p = partsIn(guess, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const want = Date.UTC(year, month - 1, day, hour, minute);
    if (asUtc === want) break;
    guess += want - asUtc;
  }
  return guess;
}

export type Repeat = "daily" | "weekdays" | "weekly" | "monthly";

/** Next occurrence after `due`, keeping the same local wall-clock time across DST. */
export function nextOccurrence(due: number, repeat: Repeat, tz: string): number {
  const p = partsIn(due, tz);
  const at = (dayOffset: number, monthOffset = 0) =>
    zonedToUtc(p.year, p.month + monthOffset, p.day + dayOffset, p.hour, p.minute, tz);
  switch (repeat) {
    case "daily":
      return at(1);
    case "weekly":
      return at(7);
    case "monthly": {
      // Clamp to the month's last day: a reminder on the 31st fires Feb 28, not Mar 3.
      const daysInNext = new Date(Date.UTC(p.year, p.month + 1, 0)).getUTCDate();
      return zonedToUtc(p.year, p.month + 1, Math.min(p.day, daysInNext), p.hour, p.minute, tz);
    }
    case "weekdays": {
      for (let d = 1; d <= 7; d++) {
        const t = at(d);
        const wd = partsIn(t, tz).weekday;
        if (wd >= 1 && wd <= 5) return t;
      }
      return at(1);
    }
  }
}

/** True if the local time of `ms` falls in [start, end), where the window may wrap midnight. "HH:MM" strings. */
export function inWindow(ms: number, tz: string, start: string, end: string): boolean {
  const p = partsIn(ms, tz);
  const now = p.hour * 60 + p.minute;
  const toMin = (s: string) => {
    const [h, m] = s.split(":").map(Number);
    return h! * 60 + (m ?? 0);
  };
  const a = toMin(start), b = toMin(end);
  return a <= b ? now >= a && now < b : now >= a || now < b;
}

/** The next UTC ms at which local time is "HH:MM", strictly after `after`. */
export function nextLocalTime(after: number, hhmm: string, tz: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  const p = partsIn(after, tz);
  let t = zonedToUtc(p.year, p.month, p.day, h!, m ?? 0, tz);
  if (t <= after) t = zonedToUtc(p.year, p.month, p.day + 1, h!, m ?? 0, tz);
  return t;
}

// The owner-facing format, as the owner asked for it: "2026-11-30 17:53 UTC (09:53 San Diego,
// local)". UTC first, because that's what's stored and computed; the owner's local wall clock
// in parens, with a day marker when its calendar date differs from the UTC date:
// "2026-12-30 03:09 UTC (22:09[-1] New York, local)". 24h, never am/pm, never a bare time
// without a date and zone.

export interface TimeFormat {
  /** IANA zone for the local part. A UTC zone drops the parens (UTC-only mode). */
  tz: string;
  /** City shown with the local time. Falls back to the label configured for `tz`, then the zone's city. */
  label?: string;
}

const UTC_ZONES = new Set(["UTC", "Etc/UTC", "Etc/UCT", "UCT", "Etc/Universal", "Universal", "Etc/Zulu", "Zulu", "GMT", "Etc/GMT", "Etc/GMT0", "Etc/GMT+0", "Etc/GMT-0", "GMT0", "Etc/Greenwich", "Greenwich"]);

// The owner's label for their zone ([owner] local_label), set once by loadConfig. Kept here
// rather than threaded through every caller: they all already pass the zone, and a label
// only applies to the zone it was configured for.
const labels = new Map<string, string>();

export function setLocalLabel(tz: string, label: string): void {
  if (label.trim()) labels.set(tz, label.trim());
  else labels.delete(tz);
}

/** "America/Los_Angeles" → "Los Angeles": the label when none is configured. */
export function zoneCity(tz: string): string {
  return (tz.split("/").pop() ?? tz).replace(/_/g, " ");
}

/** True if Intl knows `tz`, so a typo in config fails at startup rather than at the first message. */
/** The city shown for `tz`: the configured label, else the zone's own city. */
export function localLabel(tz: string): string {
  return labels.get(tz) ?? zoneCity(tz);
}

/** What a compact time (formatTick) is in, for a chart's legend: "San Diego local", or "UTC". */
export function zoneNote(tz: string): string {
  return isUtcZone(tz) ? "UTC" : `${localLabel(tz)} local`;
}

export function isZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isUtcZone(tz: string): boolean {
  return UTC_ZONES.has(tz);
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/**
 * "[-1]" when the local calendar date in `tz` is the day before the UTC date, "[+1]" the day
 * after (a bigger gap the same way), "" when they match. Counted from the two calendar dates,
 * not the hour offset: 22:09 New York is 03:09 UTC the next day, a 5-hour gap but [-1].
 */
export function dayMark(instant: number | Date, tz: string): string {
  const ms = +instant;
  const u = new Date(ms);
  const p = partsIn(ms, tz);
  const days = Math.round((Date.UTC(p.year, p.month - 1, p.day) - Date.UTC(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate())) / 86_400_000);
  return days === 0 ? "" : `[${days > 0 ? "+" : "-"}${Math.abs(days)}]`;
}

/** The one owner-facing time format. `instant` is UTC ms or a Date; `zone` an IANA zone or { tz, label }. */
export function formatTime(instant: number | Date, zone: string | TimeFormat): string {
  const { tz, label } = typeof zone === "string" ? { tz: zone, label: undefined } : zone;
  const { date, utc, local } = timeParts(instant, tz);
  return `${date} ${utc} UTC${local ? ` (${local} ${label?.trim() || localLabel(tz)}, local)` : ""}`;
}

/**
 * formatTime's parts, for a table whose header names the zones once: the UTC date, the UTC time and
 * the local time with its day marker (none when `tz` is UTC).
 */
export function timeParts(instant: number | Date, tz: string): { date: string; utc: string; local?: string } {
  const u = new Date(+instant);
  const p = partsIn(+instant, tz);
  return {
    date: ymd(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate()),
    utc: `${pad(u.getUTCHours())}:${pad(u.getUTCMinutes())}`,
    ...(isUtcZone(tz) ? {} : { local: `${pad(p.hour)}:${pad(p.minute)}${dayMark(instant, tz)}` }),
  };
}

/** ISO 8601 with the zone's offset, "2026-12-01T10:30:00-05:00": how tool inputs carry times. */
export function isoWithOffset(instant: number | Date, tz: string): string {
  const ms = Math.floor(+instant / 60_000) * 60_000;
  const p = partsIn(ms, tz);
  const off = Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms) / 60_000);
  const sign = off < 0 ? "-" : "+";
  return `${localIso(ms, tz)}:00${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** Wall-clock "yyyy-mm-ddTHH:MM" in `tz`, no offset: for APIs that take the zone separately (Google Calendar). */
export function localIso(instant: number | Date, tz: string): string {
  const p = partsIn(+instant, tz);
  return `${ymd(p.year, p.month, p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * A chart axis tick in `tz`: "2026-11-30", or "11-30 14:00" with the time. Axes have no room
 * for formatTime's full stamp; the chart states its zone, and its "last" row uses formatTime.
 */
export function formatTick(instant: number | Date, tz: string, withTime: boolean): string {
  const p = partsIn(+instant, tz);
  return withTime ? `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}` : ymd(p.year, p.month, p.day);
}