import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { profileSummary } from "../travel/profile.js";
import { exactBookingLinks } from "../integrations/serpapi.js";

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
    "Search real flights and fares (Google Flights, or Duffel once its account is live), every airline including Delta and United, one-way or round trip. Codes are IATA airport or city codes (NYC covers JFK/LGA/EWR). Returns price in USD, airlines, flight numbers with local times, stops, duration and included bags. Use airlines to limit to carriers, e.g. ['DL'] or ['DL','UA']. Each result has book_on_airline links: google_flights (pick the flight, then 'Book with Delta/United' carries that exact flight to the airline), delta_app or united_app (opens the airline's app on its booking screen, not prefilled), and for United united_web_prefilled (the search, filled in, on united.com). Mormo can't buy flights itself yet.",
  input: z.object({
    from: z.string().min(3).max(3),
    to: z.string().min(3).max(3),
    depart_date: Day,
    return_date: Day.optional(),
    adults: z.number().int().min(1).max(9).default(1),
    cabin: z.enum(["economy", "premium_economy", "business", "first"]).default("economy"),
    max_connections: z.number().int().min(0).max(2).default(1),
    airlines: z.array(z.string().regex(/^[A-Z0-9]{2}$/)).max(6).optional().describe("IATA airline codes to limit to, e.g. ['DL','UA']"),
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
      if (!ctx.googleFlights?.configured) throw new Error("flight search isn't set up: it needs the SerpApi key (secrets/serpapi-key)");
      return untrusted("google flights", await ctx.googleFlights.search(q));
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

const flightBookLinks = defineTool({
  name: "flight_book_links",
  description:
    "For one flight from flight_search (its booking_token): the airline's own booking link for that exact flight, one per fare (e.g. Delta Basic / Main / Comfort+, United Basic / Economy), with price and what each includes. United's opens the United app with the flight loaded, one tap from booking (tested). Delta's opens delta.com in the browser with the flight and fare selected (Delta's app takes no flight from a link; tested). Costs one search, so use it for the one to three flights you recommend or the owner picks. Pass the same route, dates and passengers as the search.",
  input: z.object({
    from: z.string().regex(/^[A-Z]{3}$/),
    to: z.string().regex(/^[A-Z]{3}$/),
    depart_date: Day,
    return_date: Day.optional(),
    adults: z.number().int().min(1).max(9).default(1),
    booking_token: z.string().min(20).max(4000),
  }),
  async run(i, ctx) {
    const key = ctx.googleFlights?.key();
    if (!key) throw new Error("needs the SerpApi key");
    const fares = await exactBookingLinks(key, { from: i.from, to: i.to, departDate: i.depart_date, returnDate: i.return_date, adults: i.adults, cabin: "economy", sort: "price", max: 1 }, i.booking_token);
    return untrusted("google flights", { fares, note: "Links are for this exact flight and fare and stay valid for a few hours." });
  },
});

export const TRAVEL_TOOLS: ToolDef[] = [travelPlaces, flightSearch, flightBookLinks, travellerProfile] as ToolDef[];
