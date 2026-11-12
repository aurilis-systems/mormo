import { bookingLinks } from "./flightlinks.js";

// Google Flights results through SerpApi (https://serpapi.com/google-flights-api): the one
// search source with Delta and United inventory that needs no airline or agency contract.
// (Kiwi.com was tried first and dropped: it carries neither airline.) Search only; booking happens on the airline's site via the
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
  booking_token?: string;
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
  constructor(readonly key: () => string | undefined) {}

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
          book_on_airline: bookingLinks(q, carriers, [], body.search_metadata?.google_flights_url),
          booking_token: o.booking_token,
        };
      }),
    };
  }
}

// ── Google Hotels: live rates from the hotels' own sites and the big agencies ──

export interface GhQuery {
  query: string;
  checkin: string;
  checkout: string;
  adults: number;
  minStars?: number;
  minRating?: number;
  freeCancellation: boolean;
  sort: "relevance" | "price" | "rating" | "reviews";
  maxPrice?: number;
  max: number;
}

interface GhProperty {
  name: string;
  link?: string;
  property_token?: string;
  serpapi_property_details_link?: string;
  rate_per_night?: { extracted_lowest?: number };
  total_rate?: { extracted_lowest?: number };
  overall_rating?: number;
  reviews?: number;
  extracted_hotel_class?: number;
  hotel_class?: string;
  amenities?: string[];
  gps_coordinates?: { latitude: number; longitude: number };
  check_in_time?: string;
  check_out_time?: string;
  prices?: GhPrice[];
  featured_prices?: GhPrice[];
  address?: string;
  free_cancellation?: boolean;
  type?: string;
}

interface GhPrice {
  source: string;
  link?: string;
  official?: boolean;
  free_cancellation?: boolean;
  rate_per_night?: { extracted_lowest?: number; extracted_before_taxes_fees?: number };
  total_rate?: { extracted_lowest?: number };
}

/** Agencies big enough to stand behind a booking; small resellers are where reservations go missing. */
const MAJOR = /^(booking\.com|expedia(\.com)?|hotels\.com|priceline|agoda|trip\.com|marriott|hilton|hyatt|ihg|accor|choice hotels|wyndham|best western|kayak|orbitz|travelocity|vrbo(\.com)?|airbnb)/i;

/** Each booking source with its price and its own link, the hotel's official site first. */
function whereToBook(h: GhProperty) {
  const seen = new Set<string>();
  return [...(h.featured_prices ?? []), ...(h.prices ?? [])]
    .filter((p) => p.source && !seen.has(p.source) && (seen.add(p.source), true))
    .sort((a, b) => Number(!!b.official) - Number(!!a.official))
    .slice(0, 6)
    .map((p) => ({ source: p.source, official_site: !!p.official, reputable: !!p.official || MAJOR.test(p.source), per_night_usd: p.rate_per_night?.extracted_lowest, total_usd: p.total_rate?.extracted_lowest, free_cancellation: p.free_cancellation, link: p.link }));
}

/** Prices from every source, with booking links, for one hotel from a search (one search). */
export async function googleHotelDetails(key: string, token: string, q: { checkin: string; checkout: string; adults: number }) {
  const p = new URLSearchParams({ engine: "google_hotels", q: "hotel", property_token: token, check_in_date: q.checkin, check_out_date: q.checkout, adults: String(q.adults), currency: "USD", gl: "us", hl: "en", api_key: key });
  const res = await fetch(`https://serpapi.com/search.json?${p}`, { signal: AbortSignal.timeout(60_000) });
  const h = (await res.json().catch(() => ({}))) as GhProperty & { error?: string; phone?: string };
  if (!res.ok || h.error) throw new Error(`Google Hotels: ${h.error ?? `HTTP ${res.status}`}`);
  return { name: h.name, address: h.address, phone: h.phone, hotel_site: h.link, per_night_usd: h.rate_per_night?.extracted_lowest, total_usd: h.total_rate?.extracted_lowest, check_in: h.check_in_time, check_out: h.check_out_time, where_to_book: whereToBook(h) };
}

export async function googleHotels(key: string, q: GhQuery) {
  const p = new URLSearchParams({
    engine: "google_hotels",
    q: q.query,
    check_in_date: q.checkin,
    check_out_date: q.checkout,
    adults: String(q.adults),
    currency: "USD",
    gl: "us",
    hl: "en",
    api_key: key,
  });
  const sort = { relevance: undefined, price: "3", rating: "8", reviews: "13" }[q.sort];
  if (sort) p.set("sort_by", sort);
  if (q.minStars) p.set("hotel_class", [2, 3, 4, 5].filter((n) => n >= q.minStars!).join(","));
  // rating: 7 = 3.5+, 8 = 4.0+, 9 = 4.5+ (out of 5)
  if (q.minRating) p.set("rating", q.minRating >= 4.5 ? "9" : q.minRating >= 4 ? "8" : "7");
  if (q.freeCancellation) p.set("free_cancellation", "true");
  if (q.maxPrice) p.set("max_price", String(q.maxPrice));
  const res = await fetch(`https://serpapi.com/search.json?${p}`, { signal: AbortSignal.timeout(60_000) });
  const body = (await res.json().catch(() => ({}))) as GhProperty & { error?: string; properties?: GhProperty[]; search_metadata?: { google_hotels_url?: string } };
  if (!res.ok || body.error) throw new Error(`Google Hotels: ${body.error ?? `HTTP ${res.status}`}`);
  // A query that names one hotel gets that hotel's own page back instead of a list.
  if (!body.properties && body.name) body.properties = [body];
  const nights = Math.max(1, Math.round((Date.parse(q.checkout) - Date.parse(q.checkin)) / 86400_000));
  return {
    source: "Google Hotels (via SerpApi). Rates are live but not locked; the owner books through a link.",
    nights,
    google_hotels_url: body.search_metadata?.google_hotels_url,
    hotels: (body.properties ?? []).slice(0, q.max).map((h) => ({
      name: h.name,
      stars: h.extracted_hotel_class,
      guest_rating_of_5: h.overall_rating,
      reviews: h.reviews,
      per_night_usd: h.rate_per_night?.extracted_lowest,
      total_usd: h.total_rate?.extracted_lowest,
      free_cancellation: h.free_cancellation,
      where_to_book: whereToBook(h),
      property_token: h.property_token,
      hotel_site: h.link,
      map: h.gps_coordinates ? `https://www.google.com/maps/search/?api=1&query=${h.gps_coordinates.latitude},${h.gps_coordinates.longitude}` : undefined,
      amenities: (h.amenities ?? []).slice(0, 8),
    })),
  };
}

/**
 * The airline's own booking link for one exact flight, the way Google Flights' "Book with
 * <airline>" hands it over: SerpApi returns the booking request behind that button, and
 * Google answers it with a page that forwards to the airline. For United that's the app's
 * metasearch path (/Booking/SearchInjection/VendorQueryPinDown), which the United app claims;
 * for Delta, /flight-search/search with the flight and fare filled in. One fare per option.
 */
/**
 * Percent-encode the query fully. Delta's raw links carry ':' and '[0]' in the query, and
 * Signal on iOS stopped detecting them as links (tested 2026-11-12).
 */
export function tidyLink(raw: string): string {
  const u = new URL(raw);
  const qs = [...u.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `${u.origin}${u.pathname}${qs ? `?${qs}` : ""}`;
}

export async function exactBookingLinks(key: string, q: GfQuery, bookingToken: string) {
  const p = new URLSearchParams({
    engine: "google_flights",
    departure_id: q.from,
    arrival_id: q.to,
    outbound_date: q.departDate,
    type: q.returnDate ? "1" : "2",
    adults: String(q.adults),
    currency: "USD",
    hl: "en",
    gl: "us",
    booking_token: bookingToken,
    api_key: key,
  });
  if (q.returnDate) p.set("return_date", q.returnDate);
  const res = await fetch(`https://serpapi.com/search.json?${p}`, { signal: AbortSignal.timeout(60_000) });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    booking_options?: { together?: { book_with?: string; price?: number; option_title?: string; extensions?: string[]; booking_request?: { url: string; post_data: string } } }[];
  };
  if (!res.ok || body.error) throw new Error(`Google Flights booking options: ${body.error ?? `HTTP ${res.status}`}`);
  const out: { book_with: string; fare: string; price_usd?: number; includes?: string[]; link?: string; note?: string }[] = [];
  for (const o of (body.booking_options ?? []).slice(0, 6)) {
    const t = o.together;
    if (!t?.booking_request) continue;
    let link: string | undefined;
    try {
      // Only Google's own endpoint: never post the request anywhere else.
      if (new URL(t.booking_request.url).hostname !== "www.google.com") throw new Error("unexpected booking endpoint");
      const r = await fetch(t.booking_request.url, { method: "POST", body: t.booking_request.post_data, headers: { "Content-Type": "application/x-www-form-urlencoded" }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
      const loc = r.headers.get("location");
      const html = loc ? "" : await r.text();
      // The page forwards to the seller; take its link, preferring one on the seller's own domain.
      const urls = (html.match(/https:\/\/[^"' <>]+/g) ?? []).filter((u) => !/^https:\/\/([a-z0-9-]+\.)*(google|gstatic|googleapis|googleusercontent|doubleclick)\.com/i.test(u));
      const word = (t.book_with ?? "").toLowerCase().split(/\s+/)[0] ?? "";
      const found = loc ?? urls.find((u) => word && new URL(u.replaceAll("&amp;", "&")).hostname.includes(word)) ?? urls[0];
      if (found) link = tidyLink(found.replaceAll("&amp;", "&"));
    } catch {
      /* fall through: no link for this fare */
    }
    out.push({ book_with: t.book_with ?? "?", fare: t.option_title ?? "", price_usd: t.price, includes: t.extensions?.slice(0, 4), link, note: link ? undefined : "no direct link; use Google Flights" });
  }
  return out;
}
