// Wall-clock helpers for one fixed IANA zone, without a date library.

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

export function formatLocal(ms: number, tz: string): string {
  const p = partsIn(ms, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  const abbr =
    new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
      .formatToParts(new Date(ms))
      .find((x) => x.type === "timeZoneName")?.value ?? tz;
  return `${WEEKDAYS[p.weekday]} ${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} ${abbr}`;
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
