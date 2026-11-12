import type { DB } from "../db.js";
import { kvGet, kvSet } from "../db.js";
import type { Alerts } from "../alerts/alerts.js";
import { formatLocal } from "../time.js";
import { localToMs, type Extracted } from "./bookings.js";

// Flight-day help for flights that reached the calendar through the bookings import:
//   - a check-in reminder 24 hours before each departure, with the airline's check-in link
//   - on the day, live status from FlightAware AeroAPI (if the owner added a key): delays,
//     gate and terminal, cancellations, diversions, as they change
// Runs in code on a timer; no model calls.

export interface FlightLeg {
  bookingId: number;
  confirmation: string;
  airline: string; // IATA, e.g. DL
  number: string; // e.g. 5357
  title: string;
  departMs: number;
  arriveMs: number;
}

/** Flight legs from bookings Mormo added to the calendar. */
export function upcomingLegs(db: DB, now: number, horizonMs = 36 * 3600_000): FlightLeg[] {
  const rows = db.prepare("SELECT id, confirmation, events FROM bookings WHERE kind = 'flight' AND state = 'added'").all() as { id: number; confirmation: string; events: string }[];
  const legs: FlightLeg[] = [];
  for (const r of rows) {
    const x = JSON.parse(r.events) as Extracted;
    for (const e of x.events ?? []) {
      const m = /\b([A-Z0-9]{2})\s?(\d{1,4})\b/.exec(e.title);
      if (!m || e.all_day) continue;
      const departMs = localToMs(e.start, e.timezone);
      const arriveMs = localToMs(e.end, e.end_timezone ?? e.timezone);
      if (arriveMs < now || departMs - now > horizonMs) continue;
      legs.push({ bookingId: r.id, confirmation: r.confirmation, airline: m[1]!, number: m[2]!, title: e.title, departMs, arriveMs });
    }
  }
  return legs.sort((a, b) => a.departMs - b.departMs);
}

const CHECKIN: Record<string, string> = {
  DL: "https://www.delta.com/mytrips/",
  UA: "https://www.united.com/en/us/checkin",
  AA: "https://www.aa.com/reservation/view/find-your-trip",
  B6: "https://www.jetblue.com/check-in",
  WN: "https://www.southwest.com/air/check-in/",
  AS: "https://www.alaskaair.com/checkin",
};

export interface FlightStatus {
  status: string;
  cancelled: boolean;
  diverted: boolean;
  departureDelayMin: number;
  arrivalDelayMin: number;
  estimatedOut?: string;
  estimatedIn?: string;
  gateOrigin?: string;
  terminalOrigin?: string;
  gateDestination?: string;
  baggageClaim?: string;
}

/** FlightAware AeroAPI: the flight on this departure date. */
export async function aeroStatus(key: string, leg: FlightLeg): Promise<FlightStatus | undefined> {
  const day = 86400_000;
  const q = new URLSearchParams({ ident_type: "designator", start: new Date(leg.departMs - day / 2).toISOString().slice(0, 19) + "Z", end: new Date(leg.departMs + day / 2).toISOString().slice(0, 19) + "Z" });
  const res = await fetch(`https://aeroapi.flightaware.com/aeroapi/flights/${leg.airline}${leg.number}?${q}`, { headers: { "x-apikey": key, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`AeroAPI ${res.status}`);
  type F = { scheduled_out?: string; estimated_out?: string; estimated_in?: string; status?: string; cancelled?: boolean; diverted?: boolean; departure_delay?: number; arrival_delay?: number; gate_origin?: string; terminal_origin?: string; gate_destination?: string; baggage_claim?: string };
  const body = (await res.json()) as { flights?: F[] };
  const f = (body.flights ?? []).sort((a, b) => Math.abs(Date.parse(a.scheduled_out ?? "") - leg.departMs) - Math.abs(Date.parse(b.scheduled_out ?? "") - leg.departMs))[0];
  if (!f) return undefined;
  return {
    status: f.status ?? "",
    cancelled: !!f.cancelled,
    diverted: !!f.diverted,
    departureDelayMin: Math.round((f.departure_delay ?? 0) / 60),
    arrivalDelayMin: Math.round((f.arrival_delay ?? 0) / 60),
    estimatedOut: f.estimated_out,
    estimatedIn: f.estimated_in,
    gateOrigin: f.gate_origin ?? undefined,
    terminalOrigin: f.terminal_origin ?? undefined,
    gateDestination: f.gate_destination ?? undefined,
    baggageClaim: f.baggage_claim ?? undefined,
  };
}

/** What changed between two status readings that the owner should hear about. */
export function statusChanges(prev: FlightStatus | undefined, cur: FlightStatus): { severity: "notify" | "urgent"; text: string }[] {
  const out: { severity: "notify" | "urgent"; text: string }[] = [];
  if (cur.cancelled && !prev?.cancelled) out.push({ severity: "urgent", text: "CANCELLED" });
  if (cur.diverted && !prev?.diverted) out.push({ severity: "urgent", text: "diverted" });
  const delay = cur.departureDelayMin;
  const was = prev?.departureDelayMin ?? 0;
  // Tell on a new delay of 15+ minutes, and again when it moves by 15+ either way.
  if ((delay >= 15 && Math.abs(delay - was) >= 15) || (was >= 15 && delay < 15)) out.push({ severity: delay >= 60 ? "urgent" : "notify", text: delay >= 15 ? `delayed ${delay} min` : "back on time" });
  const gate = [cur.terminalOrigin && `terminal ${cur.terminalOrigin}`, cur.gateOrigin && `gate ${cur.gateOrigin}`].filter(Boolean).join(", ");
  const prevGate = prev ? [prev.terminalOrigin && `terminal ${prev.terminalOrigin}`, prev.gateOrigin && `gate ${prev.gateOrigin}`].filter(Boolean).join(", ") : "";
  if (gate && gate !== prevGate) out.push({ severity: "notify", text: prevGate ? `gate change: ${gate} (was ${prevGate})` : `departs from ${gate}` });
  return out;
}

export class FlightDay {
  private lastCheck = 0;

  constructor(
    private db: DB,
    private alerts: Alerts,
    private tz: string,
    private aeroKey: () => string | undefined,
  ) {}

  async poll(now = Date.now()): Promise<void> {
    if (now - this.lastCheck < 5 * 60_000) return;
    this.lastCheck = now;
    for (const leg of upcomingLegs(this.db, now)) {
      const id = `${leg.airline}${leg.number}:${new Date(leg.departMs).toISOString().slice(0, 10)}`;
      const when = formatLocal(leg.departMs, this.tz);
      // Check-in opens 24h out on most US airlines.
      const untilDep = leg.departMs - now;
      if (untilDep <= 24 * 3600_000 && untilDep > 2 * 3600_000 && !kvGet(this.db, `flightday.checkin.${id}`)) {
        kvSet(this.db, `flightday.checkin.${id}`, String(now));
        await this.alerts.raise({
          source: "travel",
          key: `checkin:${id}`,
          severity: "notify",
          title: `Check in: ${leg.airline} ${leg.number}, ${when}`,
          detail: `${leg.title}${leg.confirmation ? ` · confirmation ${leg.confirmation}` : ""}`,
          link: CHECKIN[leg.airline] ?? `https://www.google.com/search?q=${encodeURIComponent(`${leg.airline} ${leg.number} check in`)}`,
        });
      }
      // Live status from 6h before departure until it lands, every 15 minutes.
      const key = this.aeroKey();
      if (!key || untilDep > 6 * 3600_000) continue;
      const last = Number(kvGet(this.db, `flightday.polled.${id}`) ?? 0);
      if (now - last < 15 * 60_000) continue;
      kvSet(this.db, `flightday.polled.${id}`, String(now));
      let cur: FlightStatus | undefined;
      try {
        cur = await aeroStatus(key, leg);
      } catch {
        continue;
      }
      if (!cur) continue;
      const prevRaw = kvGet(this.db, `flightday.status.${id}`);
      const prev = prevRaw ? (JSON.parse(prevRaw) as FlightStatus) : undefined;
      kvSet(this.db, `flightday.status.${id}`, JSON.stringify(cur));
      for (const c of statusChanges(prev, cur)) {
        const est = cur.estimatedOut ? `, now departing ${formatLocal(Date.parse(cur.estimatedOut), this.tz).replace(/^\w+ \d{4}-\d{2}-\d{2} /, "")}` : "";
        await this.alerts.raise({
          source: "travel",
          key: `flight:${id}:${c.text}`,
          severity: c.severity,
          title: `${leg.airline} ${leg.number}: ${c.text}`,
          detail: `${leg.title}, scheduled ${when}${c.text.startsWith("delayed") ? est : ""}${cur.gateDestination ? `. Arrives at gate ${cur.gateDestination}` : ""}${cur.baggageClaim ? `, bags at ${cur.baggageClaim}` : ""}.`,
          link: `https://www.flightaware.com/live/flight/${leg.airline}${leg.number}`,
        });
      }
    }
  }
}
