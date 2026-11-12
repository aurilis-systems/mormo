import { bookingLinks } from "./kiwi.js";

// Google Flights results through SerpApi (https://serpapi.com/google-flights-api): the one
// search source with Delta and United inventory that needs no airline or agency contract.
// Kiwi carries neither airline. Search only; booking happens on the airline's site via the
// Google Flights handoff.

export interface GfQuery {
  from: string;
  to: string;
  departDate: string;
  returnDate?: string;
  adults: number;
  cabin: "economy" | "premium_economy" | "business" | "first";
  airlines?: string[];
  maxStops?: number;
  departAfterHour?: number;
  departBeforeHour?: number;
  sort: "price" | "duration" | "quality" | "date";
  max: number;
}

interface GfFlight {
  departure_airport: { id: string; time: string };
  arrival_airport: { id: string; time: string };
  duration: number;
  airline: string;
  flight_number: string;
  travel_class?: string;
  airplane?: string;
  legroom?: string;
  often_delayed_by_over_30_min?: boolean;
  overnight?: boolean;
}
interface GfOption {
  flights: GfFlight[];
  layovers?: { duration: number; id: string; overnight?: boolean }[];
  total_duration: number;
  price?: number;
  type?: string;
}

const CLASS = { economy: "1", premium_economy: "2", business: "3", first: "4" } as const;
const SORT = { quality: "1", price: "2", date: "3", duration: "5" } as const;
const hm = (m: number) => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;

export class GoogleFlights {
  constructor(private key: () => string | undefined) {}

  get configured(): boolean {
    return !!this.key();
  }

  async search(q: GfQuery) {
    const key = this.key();
    if (!key) throw new Error("Google Flights search isn't set up (secrets/serpapi-key)");
    const p = new URLSearchParams({
      engine: "google_flights",
      departure_id: q.from,
      arrival_id: q.to,
      outbound_date: q.departDate,
      type: q.returnDate ? "1" : "2",
      adults: String(q.adults),
      travel_class: CLASS[q.cabin],
      currency: "USD",
      hl: "en",
      gl: "us",
      sort_by: SORT[q.sort],
      api_key: key,
    });
    if (q.returnDate) p.set("return_date", q.returnDate);
    if (q.airlines?.length) p.set("include_airlines", q.airlines.join(","));
    // stops: 0 any, 1 nonstop, 2 one stop or fewer, 3 two or fewer.
    if (q.maxStops !== undefined) p.set("stops", String(Math.min(3, q.maxStops + 1)));
    if (q.departAfterHour !== undefined || q.departBeforeHour !== undefined) p.set("outbound_times", `${q.departAfterHour ?? 0},${q.departBeforeHour ?? 23}`);

    const res = await fetch(`https://serpapi.com/search.json?${p}`, { signal: AbortSignal.timeout(60_000) });
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      search_metadata?: { google_flights_url?: string };
      best_flights?: GfOption[];
      other_flights?: GfOption[];
      price_insights?: { lowest_price?: number; price_level?: string; typical_price_range?: [number, number] };
    };
    if (!res.ok || body.error) throw new Error(`Google Flights: ${body.error ?? `HTTP ${res.status}`}`);
    const options = [...(body.best_flights ?? []), ...(body.other_flights ?? [])].filter((o) => o.price !== undefined).slice(0, q.max);
    return {
      source: "Google Flights (via SerpApi)",
      google_flights_url: body.search_metadata?.google_flights_url,
      price_insights: body.price_insights
        ? { lowest_usd: body.price_insights.lowest_price, level: body.price_insights.price_level, typical_range_usd: body.price_insights.typical_price_range }
        : undefined,
      note: q.returnDate ? "Round-trip prices; flights shown are the outbound. Return options are chosen on Google Flights or the airline's site." : undefined,
      results: options.map((o) => {
        const carriers = [...new Set(o.flights.map((f) => f.flight_number.split(" ")[0]!))];
        return {
          price_usd: o.price,
          total_duration: hm(o.total_duration),
          stops: o.flights.length - 1,
          flights: o.flights.map(
            (f) =>
              `${f.flight_number} ${f.departure_airport.id}→${f.arrival_airport.id} ${f.departure_airport.time.slice(11)}–${f.arrival_airport.time.slice(11)}${f.overnight ? " (+1)" : ""}${f.airplane ? `, ${f.airplane}` : ""}${f.often_delayed_by_over_30_min ? ", often delayed 30+ min" : ""}`,
          ),
          layovers: (o.layovers ?? []).map((l) => `${l.id} ${hm(l.duration)}${l.overnight ? " overnight" : ""}`),
          airlines: [...new Set(o.flights.map((f) => f.airline))],
          book_on_airline: bookingLinks(q, carriers, o.flights.map((f) => f.flight_number.replace(" ", ""))),
        };
      }),
    };
  }
}
