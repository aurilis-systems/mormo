import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { profileSummary } from "../travel/profile.js";
import { bookingLinks } from "../integrations/kiwi.js";

function duffelOf(ctx: ToolCtx) {
  if (!ctx.duffel) throw new Error("flight search isn't set up");
  return ctx.duffel;
}

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const HHMM = z.string().regex(/^\d{2}:\d{2}$/);

const travelPlaces = defineTool({
  name: "travel_places",
  description: "Look up airport and city codes (IATA) by name, e.g. 'burlington' → BTV, 'new york' → NYC/JFK. Search the city or airport name alone (no state or country words; 'burlington vermont' finds nothing). Use before flight_search when unsure of a code.",
  input: z.object({ query: z.string().min(2).max(80) }),
  async run(i, ctx) {
    return duffelOf(ctx).places(i.query);
  },
});

const flightSearch = defineTool({
  name: "flight_search",
  description:
    "Search real flights and fares (Kiwi.com's search, or Duffel once its account is live), one-way or round trip. Codes are IATA airport or city codes (NYC covers JFK/LGA/EWR). Returns price in USD, airlines, flight numbers with local times, stops, duration and included bags. Only real tickets: no self-transfers between separate tickets, no airport changes. Use airlines to limit to carriers, e.g. ['DL'] or ['DL','UA']. Each result has book_on_airline links (Google Flights for that exact flight, which hands off to the airline's site with the flight selected, plus a delta.com or united.com search when it's all one airline): give those, since the owner books Delta and United on the airline's site, signed in, with their saved card and miles. Mormo can't buy flights itself yet.",
  input: z.object({
    from: z.string().min(3).max(3),
    to: z.string().min(3).max(3),
    depart_date: Day,
    return_date: Day.optional(),
    adults: z.number().int().min(1).max(9).default(1),
    cabin: z.enum(["economy", "premium_economy", "business", "first"]).default("economy"),
    max_connections: z.number().int().min(0).max(2).default(1),
    airlines: z.array(z.string().regex(/^[A-Z0-9]{2}$/)).max(6).optional().describe("IATA airline codes to limit to, e.g. ['DL','UA']"),
    flex_days: z.number().int().min(0).max(3).default(0).describe("Also search this many days either side of depart_date"),
    sort: z.enum(["price", "duration", "quality", "date"]).default("price"),
    depart_after: HHMM.optional().describe("Earliest local departure time for the outbound flight"),
    depart_before: HHMM.optional(),
    max_results: z.number().int().min(1).max(20).default(8),
  }),
  async run(i, ctx) {
    for (const c of [i.from, i.to]) if (!/^[A-Z]{3}$/.test(c)) throw new Error(`${c} isn't an IATA code; look it up with travel_places`);
    if (!ctx.duffel?.live) {
      const hour = (t?: string) => (t ? Number(t.slice(0, 2)) : undefined);
      const q = {
        from: i.from,
        to: i.to,
        departDate: i.depart_date,
        returnDate: i.return_date,
        adults: i.adults,
        cabin: i.cabin,
        airlines: i.airlines,
        maxStops: i.max_connections,
        departAfterHour: hour(i.depart_after),
        departBeforeHour: hour(i.depart_before),
        sort: i.sort,
        max: i.max_results,
      };
      // Google Flights has Delta and United; Kiwi has neither.
      if (ctx.googleFlights?.configured) return untrusted("google flights", await ctx.googleFlights.search(q));
      if (!ctx.kiwi) throw new Error("flight search isn't set up");
      if (i.airlines?.some((a) => a === "DL" || a === "UA"))
        return { error: "Delta and United aren't in the only search connected right now (Kiwi.com). Google Flights search needs a SerpApi key: the owner can add one (free tier) with the command in docs/setup.md. Until then, give them a Google Flights link for the route and date." };
      const r = await ctx.kiwi.search({
        from: i.from,
        to: i.to,
        departDate: i.depart_date,
        returnDate: i.return_date,
        flexDays: i.flex_days,
        adults: i.adults,
        cabin: i.cabin,
        airlines: i.airlines,
        maxStops: i.max_connections,
        departAfterHour: hour(i.depart_after),
        departBeforeHour: hour(i.depart_before),
        sort: i.sort,
        max: i.max_results,
      });
      return untrusted("kiwi", {
        source: "Kiwi.com search (prices can differ slightly on the airline's site)",
        // Kiwi has no Delta or United inventory at all, so on most US routes it misses most flights.
        coverage_warning:
          "INCOMPLETE: Kiwi.com doesn't carry Delta or United (and has gaps elsewhere), so these results are NOT all the flights on this route. Never tell the owner there are no flights or no nonstops based on this. Say the search connected right now can't see Delta or United, and give the google_flights_link so they can see every option.",
        google_flights_link: bookingLinks({ from: i.from, to: i.to, departDate: i.depart_date, returnDate: i.return_date, adults: i.adults }, [], []).google_flights,
        ...r,
      });
    }
    const r = await duffelOf(ctx).searchFlights(
      {
        origin: i.from,
        destination: i.to,
        departDate: i.depart_date,
        returnDate: i.return_date,
        adults: i.adults,
        cabin: i.cabin,
        maxConnections: i.max_connections,
        departAfter: i.depart_after,
        departBefore: i.depart_before,
      },
      i.max_results,
    );
    return untrusted("duffel", r);
  },
});

const travellerProfile = defineTool({
  name: "traveller_profile",
  description:
    "Whether the owner's traveller details are on file for bookings, and what's complete (passport validity, Known Traveler number, loyalty programs, seat preference). Returns names but never the sensitive values; those are read by booking code directly. If something's missing, tell the owner to run scripts/set-traveller.sh in their own terminal; never ask them to send passport details in chat.",
  input: z.object({}),
  async run(_i, ctx) {
    return profileSummary(ctx.cfg);
  },
});

export const TRAVEL_TOOLS: ToolDef[] = [travelPlaces, flightSearch, travellerProfile] as ToolDef[];
