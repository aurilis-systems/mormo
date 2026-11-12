import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { profileSummary } from "../travel/profile.js";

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
    "Search live flight offers (Duffel, real airline fares), cheapest first. One-way or round trip. Codes are IATA airport or city codes (NYC covers JFK/LGA/EWR). Returns price, airline, flights with local times, stops, duration, and refund/change rules. Offers expire (see expires_at), so prices are a snapshot. Compare a few date or airport options when the owner is flexible. If test_mode is true, results are Duffel's fake test airline, not real fares; say so.",
  input: z.object({
    from: z.string().min(3).max(3),
    to: z.string().min(3).max(3),
    depart_date: Day,
    return_date: Day.optional(),
    adults: z.number().int().min(1).max(9).default(1),
    cabin: z.enum(["economy", "premium_economy", "business", "first"]).default("economy"),
    max_connections: z.number().int().min(0).max(2).default(1),
    depart_after: HHMM.optional().describe("Earliest local departure time for the outbound flight"),
    depart_before: HHMM.optional(),
    max_results: z.number().int().min(1).max(20).default(8),
  }),
  async run(i, ctx) {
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
