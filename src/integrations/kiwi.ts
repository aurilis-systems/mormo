// Flight search through Kiwi.com's public MCP server (https://mcp.kiwi.com), called directly
// over JSON-RPC rather than handed to the model as an MCP toolset: that server also has a
// free-text "feedback" tool, which would be a way to send conversation data to a third
// party, and calling it ourselves lets every parameter be validated. Search only; Kiwi's
// own booking links go through Kiwi (an online agency), so for Delta and United the results
// also carry links to the airline's site, where the owner's account and saved card are.

const URL_ = "https://mcp.kiwi.com/";

export interface KiwiQuery {
  from: string;
  to: string;
  departDate: string; // YYYY-MM-DD
  returnDate?: string;
  flexDays?: number;
  adults: number;
  cabin: "economy" | "premium_economy" | "business" | "first";
  airlines?: string[];
  maxStops?: number;
  departAfterHour?: number;
  departBeforeHour?: number;
  sort: "price" | "duration" | "quality" | "date";
  max: number;
}

interface Segment {
  from: string;
  to: string;
  departureTime: string;
  arrivalTime: string;
  durationSeconds: number;
  carrier: string;
  carrierName: string;
  flightNumber: string;
  cabinClass: string;
}
interface Leg {
  from: string;
  to: string;
  departureTime: string;
  arrivalTime: string;
  durationSeconds: number;
  stops: number;
  route: string[];
  segments: Segment[];
}
interface Itinerary {
  price: number;
  priceFormatted: string;
  totalDurationSeconds: number;
  bookingUrl: string;
  baggage?: { personalItem: number; cabinBag: number; checkedBag: number };
  outbound: Leg;
  inbound: Leg | null;
}

const CABIN = { economy: "M", premium_economy: "W", business: "C", first: "F" } as const;
const dmy = (d: string) => d.split("-").reverse().join("/");
const hm = (s: number) => `${Math.floor(s / 3600)}h${String(Math.round((s % 3600) / 60)).padStart(2, "0")}m`;

/**
 * Links to finish booking on the airline's own site, which on the owner's phone open in
 * the airline's app (signed in, saved card, miles). Delta's app claims /flight-search/
 * book-a-flight (checked in delta.com's apple-app-site-association); United's file isn't
 * readable from here, so its search URL is the website's own.
 */
export function bookingLinks(q: Pick<KiwiQuery, "from" | "to" | "departDate" | "returnDate" | "adults">, carriers: string[], _flights: string[] = [], googleUrl?: string) {
  const links: Record<string, string> = {};
  const only = (c: string) => carriers.length > 0 && carriers.every((x) => x === c);
  if (only("UA")) {
    const p = new URLSearchParams({ f: q.from, t: q.to, d: q.departDate, tt: q.returnDate ? "0" : "1", sc: "7", px: String(q.adults), taxng: "1", clm: "7", st: "bestmatches" });
    if (q.returnDate) p.set("r", q.returnDate);
    links.united = `https://www.united.com/en/us/fsr/choose-flights?${p}`;
  }
  if (only("DL")) {
    const p = new URLSearchParams({ tripType: q.returnDate ? "ROUND_TRIP" : "ONE_WAY", fromCity: q.from, toCity: q.to, departureDate: q.departDate, paxCount: String(q.adults) });
    if (q.returnDate) p.set("returnDate", q.returnDate);
    links.delta = `https://www.delta.com/flight-search/book-a-flight?${p}`;
  }
  // Google's own URL for the search (from the results), not one built here.
  if (googleUrl) links.google_flights = googleUrl;
  return links;
}

function summarizeLeg(l: Leg) {
  return {
    route: l.route.join(" → "),
    depart: l.departureTime,
    arrive: l.arrivalTime,
    duration: hm(l.durationSeconds),
    stops: l.stops,
    flights: l.segments.map((s) => `${s.flightNumber.replace(/^([A-Z0-9]{2})(\d+)$/, "$1 $2")} ${s.from}→${s.to} ${s.departureTime.slice(11, 16)}–${s.arrivalTime.slice(11, 16)}`),
    airlines: [...new Set(l.segments.map((s) => s.carrierName))],
  };
}

export class Kiwi {
  private id = 0;

  async search(q: KiwiQuery) {
    const args: Record<string, unknown> = {
      flyFrom: q.from,
      flyTo: q.to,
      departureDate: dmy(q.departDate),
      departureDateFlexDays: q.flexDays ?? 0,
      adults: q.adults,
      cabinClass: CABIN[q.cabin],
      currency: "USD",
      locale: "en",
      sort: q.sort,
      // Real tickets only: no self-transfer between separate tickets, no airport changes.
      allow_self_transfer: false,
      allow_diff_airport_connection: false,
    };
    if (q.returnDate) args.returnDate = dmy(q.returnDate);
    if (q.airlines?.length) args.select_airlines = q.airlines.join(",");
    if (q.maxStops !== undefined) args.max_sector_stopovers = q.maxStops;
    if (q.departAfterHour !== undefined) args.dtime_from = q.departAfterHour;
    if (q.departBeforeHour !== undefined) args.dtime_to = q.departBeforeHour;

    const res = await fetch(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: "tools/call", params: { name: "search-flight", arguments: args } }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`Kiwi search: HTTP ${res.status}`);
    const raw = await res.text();
    const line = raw.split("\n").find((l) => l.startsWith("data: "));
    const msg = JSON.parse(line ? line.slice(6) : raw) as { result?: { content?: { text: string }[]; isError?: boolean }; error?: { message: string } };
    if (msg.error) throw new Error(`Kiwi search: ${msg.error.message}`);
    const text = msg.result?.content?.[0]?.text ?? "";
    if (msg.result?.isError) throw new Error(`Kiwi search: ${text.slice(0, 200)}`);
    const data = JSON.parse(text) as { query: string; currency: string; resultsCount: number; itineraries: Itinerary[]; error?: string | null };
    if (data.error) throw new Error(`Kiwi search: ${data.error}`);

    const results = data.itineraries.slice(0, q.max).map((it) => {
      const segs = [...it.outbound.segments, ...(it.inbound?.segments ?? [])];
      const carriers = [...new Set(segs.map((s) => s.carrier))];
      return {
        price_usd: it.price,
        total_duration: hm(it.totalDurationSeconds),
        outbound: summarizeLeg(it.outbound),
        inbound: it.inbound ? summarizeLeg(it.inbound) : null,
        bags_included: it.baggage,
        book_on_airline: bookingLinks(q, carriers, segs.map((s) => s.flightNumber)),
        book_on_kiwi: it.bookingUrl,
      };
    });
    return { query: data.query, currency: data.currency, results_count: data.resultsCount, results };
  }
}
