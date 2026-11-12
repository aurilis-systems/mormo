import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { loadTravellers } from "../travel/profile.js";
import { googleHotelDetails, googleHotels } from "../integrations/serpapi.js";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

function hotelsOf(ctx: ToolCtx) {
  if (!ctx.hotels) throw new Error("hotel booking isn't set up yet (no Nuitee/LiteAPI key in secrets/liteapi-key)");
  return ctx.hotels;
}
const cap = (ctx: ToolCtx) => ctx.cfg.hotels.max_booking_usd;
/** Supplier text in an approval: one line, no control characters, so it can't fake extra lines. */
const line = (s: string | null | undefined, max = 160) => (s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

const hotelSearch = defineTool({
  name: "hotel_search",
  description:
    "Search hotels with live rates. When Mormo can book (Nuitee connected, bookable is true) these are bookable offers for hotel_quote. Otherwise it's Google Hotels: rates across the hotels' own sites and Booking.com/Expedia, with where_to_book and hotel_site links, and the owner books through a link in their own account (put the hotel's own site first: that's where status and points count). For Google Hotels, pass query with the place and any preferences, e.g. 'hotels near Back Bay, Boston'. Give dates and a location: a city (with country code), coordinates with a radius, an airport code, or a natural-language query ('quiet boutique hotel near Union Square, San Francisco'). Returns hotels with up to 3 room offers each: total and per-night price in USD, board, refundability and cancellation terms, and taxes paid at the hotel. Prices are live but not locked: hotel_quote locks one. If sandbox is true, these are test hotels, not real ones; say so.",
  input: z.object({
    checkin: Day,
    checkout: Day,
    adults: z.number().int().min(1).max(6).default(1),
    city: z.string().max(80).optional(),
    country_code: z.string().length(2).optional().describe("ISO 3166-1 alpha-2, required with city"),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    radius_m: z.number().int().min(200).max(50_000).optional(),
    airport: z.string().regex(/^[A-Z]{3}$/).optional(),
    query: z.string().max(200).optional().describe("Natural-language search; can't be combined with airport"),
    hotel_name: z.string().max(100).optional(),
    min_stars: z.number().int().min(1).max(5).optional(),
    min_rating: z.number().min(0).max(10).optional().describe("Guest rating out of 10"),
    refundable_only: z.boolean().default(false),
    max_results: z.number().int().min(1).max(20).default(8),
  }),
  async run(i, ctx) {
    if (Date.parse(i.checkout) <= Date.parse(i.checkin)) throw new Error("checkout must be after checkin");
    if (!ctx.hotels) {
      const key = ctx.googleFlights?.key();
      if (!key) throw new Error("hotel search isn't set up: it needs the SerpApi key (Google Hotels) or a Nuitee key");
      const query = i.query ?? [i.hotel_name, i.city, i.country_code, i.airport ? `near ${i.airport} airport` : ""].filter(Boolean).join(" ");
      if (!query) throw new Error("give a query or city for Google Hotels");
      return untrusted("google hotels", {
        bookable: false,
        ...(await googleHotels(key, { query, checkin: i.checkin, checkout: i.checkout, adults: i.adults, minStars: i.min_stars, minRating: i.min_rating ? i.min_rating / 2 : undefined, freeCancellation: i.refundable_only, sort: "relevance", max: i.max_results })),
      });
    }
    const r = await hotelsOf(ctx).search({
      checkin: i.checkin,
      checkout: i.checkout,
      adults: i.adults,
      city: i.city,
      countryCode: i.country_code,
      latitude: i.latitude,
      longitude: i.longitude,
      radiusMeters: i.radius_m,
      iataCode: i.airport,
      query: i.query,
      hotelName: i.hotel_name,
      minStars: i.min_stars,
      minRating: i.min_rating,
      refundableOnly: i.refundable_only,
      maxResults: i.max_results,
    });
    return untrusted("hotel search", { bookable: true, ...r });
  },
});

const hotelQuote = defineTool({
  name: "hotel_quote",
  description:
    "Lock one offer from hotel_search and get its final, bookable price and terms (a 'prebook'). Do this before asking the owner to book, and show them exactly what it returns: hotel, dates, room, total price, taxes at the hotel, and cancellation terms. Returns a prebook_id for hotel_book. If price_changed_percent isn't 0 or cancellation_changed is true, point that out.",
  input: z.object({ offer_id: z.string().min(10).max(4000), adults: z.number().int().min(1).max(6).default(1) }),
  async run(i, ctx) {
    const q = await hotelsOf(ctx).prebook(i.offer_id, i.adults);
    return untrusted("hotel quote", { ...q, over_limit: q.currency !== "USD" ? "Not priced in USD; Mormo can't book it." : q.price > cap(ctx) ? `Over the ${cap(ctx)} USD per-booking limit; Mormo can't book this one.` : undefined });
  },
});

function holder(ctx: ToolCtx) {
  const t = loadTravellers(ctx.cfg)[0];
  if (!t) throw new Error("no traveller on file: the owner runs scripts/set-traveller.sh");
  return { firstName: t.given_name, lastName: t.family_name, email: t.email, phone: t.phone_number };
}

const hotelBook = defineTool({
  name: "hotel_book",
  description:
    "Book a quoted hotel room and pay with the card on the owner's Nuitee account. Always needs the owner's approval code; the approval shows the exact quote Mormo stored, so pass only the prebook_id from hotel_quote. The guest is the owner (name, email and phone from their traveller profile). After booking, give the booking id, price and free-cancellation deadline, and offer to add the stay to the calendar.",
  input: z.object({ prebook_id: z.string().min(3).max(200) }),
  confirm: (i, ctx) => {
    const q = hotelsOf(ctx).quote(i.prebook_id);
    if (!q) return `Book hotel quote ${i.prebook_id} (no stored quote found: this will fail).`;
    const nights = Math.round((Date.parse(q.checkout) - Date.parse(q.checkin)) / 86400_000);
    return [
      `${q.sandbox ? "[SANDBOX: test booking, no charge] " : ""}Book ${line(q.hotel_name)}${q.address ? `, ${line(q.address)}` : ""}`,
      `${line(q.checkin, 10)} → ${line(q.checkout, 10)} (${nights} night${nights === 1 ? "" : "s"}), ${q.adults} adult${q.adults === 1 ? "" : "s"}`,
      `Room: ${line(q.room)}${q.board ? `, ${line(q.board, 60)}` : ""}`,
      `Charge now: ${q.price.toFixed(2)} ${line(q.currency, 3)} to the card on your Nuitee account. ${line(q.taxes_note, 300)}`,
      line(q.cancel_terms, 300),
      q.currency !== "USD" ? "⛔ Not priced in USD: this will be refused." : q.price > cap(ctx) ? `⛔ Over your ${cap(ctx)} USD per-booking limit: this will be refused.` : "",
    ]
      .filter(Boolean)
      .join("\n");
  },
  async run(i, ctx) {
    const h = hotelsOf(ctx);
    const q = h.quote(i.prebook_id);
    if (!q) throw new Error("no stored quote with that prebook id; run hotel_quote first");
    if (q.currency !== "USD") throw new Error("refused: the quote isn't in USD, so the per-booking limit can't be checked");
    if (q.price > cap(ctx)) throw new Error(`refused: ${q.price} ${q.currency} is over the ${cap(ctx)} USD per-booking limit (hotels.max_booking_usd)`);
    if (Date.now() - q.created_at > 2 * 3600_000) throw new Error("that quote is over 2 hours old; get a fresh one with hotel_quote");
    const booked = await h.book(i.prebook_id, holder(ctx));
    // The supplier charged what the owner approved (within a cent or two), or the owner hears about it.
    const mismatch = booked.currency !== q.currency || booked.price > q.price + 0.05;
    if (mismatch)
      await ctx.alerts?.raise({ source: "hotels", key: `hotel-price:${booked.booking_id}`, severity: "urgent", title: `Hotel booking charged ${booked.price} ${booked.currency}, not the approved ${q.price} ${q.currency}`, detail: `Booking ${booked.booking_id}. Check it and cancel if it's wrong (hotel_cancel).` });
    return untrusted("hotel booking", { ...booked, approved_price: q.price, price_mismatch: mismatch || undefined });
  },
});

const hotelBookings = defineTool({
  name: "hotel_bookings",
  description: "Hotel bookings Mormo has made, newest first. With booking_id, refreshes that booking's live status and the hotel's confirmation code (it arrives some time after booking).",
  input: z.object({ booking_id: z.string().max(100).optional() }),
  readsPrivateData: true,
  async run(i, ctx) {
    const h = hotelsOf(ctx);
    return untrusted("hotel bookings", i.booking_id ? await h.status(i.booking_id) : h.bookings());
  },
});

const hotelCancel = defineTool({
  name: "hotel_cancel",
  description: "Cancel a hotel booking Mormo made. Always needs the owner's approval code; the approval says whether it's still inside the free-cancellation window.",
  input: z.object({ booking_id: z.string().min(3).max(100) }),
  confirm: (i, ctx) => {
    const b = hotelsOf(ctx).booking(i.booking_id);
    if (!b) return `Cancel hotel booking ${line(i.booking_id, 40)} (not one Mormo made).`;
    const free = b.free_cancel_until && Date.parse(b.free_cancel_until) > Date.now();
    return `${b.sandbox ? "[SANDBOX] " : ""}Cancel ${line(b.hotel_name)}, ${b.checkin} → ${b.checkout} (${b.price} ${b.currency}). ${free ? `Inside free cancellation (until ${b.free_cancel_until}).` : b.free_cancel_until ? `Past the free-cancellation deadline (${b.free_cancel_until}): a fee may apply.` : "Check the terms: it may be non-refundable."}`;
  },
  async run(i, ctx) {
    const h = hotelsOf(ctx);
    if (!h.booking(i.booking_id)) throw new Error("not a booking Mormo made");
    return untrusted("hotel cancellation", await h.cancel(i.booking_id));
  },
});

const hotelDetails = defineTool({
  name: "hotel_details",
  description:
    "For one hotel from a Google Hotels search (its property_token): the price at every booking source (the hotel's own site, Booking.com, Expedia and others), each with its own booking link, plus address, phone and check-in times. Costs one search; use it for the one or two hotels the owner is interested in, then give the links, the hotel's own site first.",
  input: z.object({ property_token: z.string().min(5).max(200), checkin: Day, checkout: Day, adults: z.number().int().min(1).max(6).default(1) }),
  async run(i, ctx) {
    const key = ctx.googleFlights?.key();
    if (!key) throw new Error("needs the SerpApi key");
    return untrusted("google hotels", await googleHotelDetails(key, i.property_token, i));
  },
});

export const HOTEL_TOOLS: ToolDef[] = [hotelSearch, hotelDetails, hotelQuote, hotelBook, hotelBookings, hotelCancel] as ToolDef[];
