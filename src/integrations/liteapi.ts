import { randomBytes } from "node:crypto";
import type { DB } from "../db.js";

// Hotel search and booking through Nuitee's LiteAPI (formerly liteapi.travel).
// search (/hotels/rates) → prebook (locks the rate, returns the final price) → book.
// Payment is ACC_CREDIT_CARD: the card on the owner's Nuitee account, charged at booking.
// With a sandbox key the same calls run against test inventory and nothing is charged.
//
// Every price and term the owner approves comes from the prebook response that this code
// stored, never from the model's own text, and the book call takes only the prebook id.

export const HOTEL_SCHEMA = `
CREATE TABLE IF NOT EXISTS hotel_quotes (
  prebook_id TEXT PRIMARY KEY,
  hotel_id TEXT NOT NULL,
  hotel_name TEXT NOT NULL,
  address TEXT NOT NULL,
  checkin TEXT NOT NULL,
  checkout TEXT NOT NULL,
  room TEXT NOT NULL,
  board TEXT NOT NULL,
  adults INTEGER NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL,
  refundable INTEGER NOT NULL,
  free_cancel_until TEXT,
  cancel_terms TEXT NOT NULL,
  taxes_note TEXT NOT NULL,
  sandbox INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hotel_bookings (
  booking_id TEXT PRIMARY KEY,
  prebook_id TEXT NOT NULL,
  client_reference TEXT NOT NULL,
  hotel_name TEXT NOT NULL,
  checkin TEXT NOT NULL,
  checkout TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  free_cancel_until TEXT,
  sandbox INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

const API = "https://api.liteapi.travel/v3.0";
const BOOK = "https://book.liteapi.travel/v3.0";

export interface HotelSearch {
  checkin: string;
  checkout: string;
  adults: number;
  city?: string;
  countryCode?: string;
  latitude?: number;
  longitude?: number;
  radiusMeters?: number;
  iataCode?: string;
  query?: string;
  hotelName?: string;
  minStars?: number;
  minRating?: number;
  refundableOnly: boolean;
  maxResults: number;
}

interface Money {
  amount: number;
  currency: string;
}
interface CancelPolicies {
  cancelPolicyInfos?: { cancelTime: string; amount: number; currency: string; type: string; timezone?: string }[];
  hotelRemarks?: string[];
  refundableTag?: string;
}
interface Rate {
  rateId: string;
  name: string;
  boardName?: string;
  boardType?: string;
  maxOccupancy?: number;
  retailRate: { total: Money[]; taxesAndFees?: { included: boolean; description: string; amount: number; currency: string }[] | null };
  cancellationPolicies?: CancelPolicies;
}

export function cancelSummary(p: CancelPolicies | undefined): { refundable: boolean; freeUntil?: string; terms: string } {
  const infos = [...(p?.cancelPolicyInfos ?? [])].sort((a, b) => a.cancelTime.localeCompare(b.cancelTime));
  const refundable = p?.refundableTag === "RFN";
  if (!refundable) return { refundable: false, terms: "Non-refundable." };
  const first = infos[0];
  const freeUntil = first?.cancelTime;
  const terms = first
    ? `Free cancellation until ${first.cancelTime}${first.timezone ? ` (${first.timezone})` : ""}; after that, ${first.amount} ${first.currency}.`
    : "Refundable.";
  return { refundable, freeUntil, terms };
}

function taxesNote(r: Rate): string {
  const unpaid = (r.retailRate.taxesAndFees ?? []).filter((t) => !t.included);
  if (!unpaid.length) return "Taxes and fees included.";
  return `Paid at the hotel: ${unpaid.map((t) => `${t.description} ${t.amount} ${t.currency}`).join(", ")}.`;
}

export class LiteApi {
  constructor(
    private db: DB,
    private key: () => string,
    private nationality = "US",
  ) {}

  get sandbox(): boolean {
    return this.key().startsWith("sand_");
  }

  private async call<T>(base: string, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: { "X-API-Key": this.key(), Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 45_000),
    });
    const text = await res.text();
    let body: { data?: unknown; error?: { code?: number; message?: string; description?: string } } = {};
    try {
      body = JSON.parse(text);
    } catch {
      /* non-JSON error page */
    }
    if (!res.ok || body.error) {
      const e = body.error;
      throw new Error(`hotel API ${res.status}${e?.code ? ` (${e.code})` : ""}: ${(e?.message ?? e?.description ?? text).slice(0, 200)}`);
    }
    return body as T;
  }

  async search(s: HotelSearch) {
    const body: Record<string, unknown> = {
      checkin: s.checkin,
      checkout: s.checkout,
      currency: "USD",
      guestNationality: this.nationality,
      occupancies: [{ adults: s.adults }],
      maxRatesPerHotel: 3,
      includeHotelData: true,
      timeout: 12,
      limit: 60,
      refundableRatesOnly: s.refundableOnly,
      sort: [{ field: "top_picks", direction: "descending" }],
    };
    if (s.query) body.aiSearch = s.query;
    if (s.city) body.cityName = s.city;
    if (s.countryCode) body.countryCode = s.countryCode;
    if (s.latitude !== undefined && s.longitude !== undefined) Object.assign(body, { latitude: s.latitude, longitude: s.longitude, radius: s.radiusMeters ?? 3000 });
    if (s.iataCode) body.iataCode = s.iataCode;
    if (s.hotelName) body.hotelName = s.hotelName;
    if (s.minStars) body.starRating = [1, 2, 3, 4, 5].filter((n) => n >= s.minStars!);
    if (s.minRating) body.minRating = s.minRating;

    const r = await this.call<{
      data: { hotelId: string; roomTypes: { offerId: string; name: string; offerRetailRate?: Money; rates: Rate[] }[] }[];
      hotels?: { id: string; name: string; address?: string; city_name?: string; rating?: number; stars?: number; review_count?: number; latitude?: number; longitude?: number }[];
      sandbox?: boolean;
    }>(API, "/hotels/rates", { body, timeoutMs: 40_000 });
    const info = new Map((r.hotels ?? []).map((h) => [h.id, h]));
    const nights = Math.max(1, Math.round((Date.parse(s.checkout) - Date.parse(s.checkin)) / 86400_000));
    const hotels = r.data
      .map((h) => {
        const meta = info.get(h.hotelId);
        const offers = h.roomTypes
          .map((rt) => {
            const rate = rt.rates[0]!;
            const total = rt.offerRetailRate?.amount ?? rate.retailRate.total[0]?.amount ?? 0;
            const c = cancelSummary(rate.cancellationPolicies);
            return {
              offer_id: rt.offerId,
              room: rt.name || rate.name,
              board: rate.boardName ?? rate.boardType ?? "",
              total_usd: Math.round(total * 100) / 100,
              per_night_usd: Math.round((total / nights) * 100) / 100,
              refundable: c.refundable,
              cancellation: c.terms,
              taxes: taxesNote(rate),
            };
          })
          .sort((a, b) => a.total_usd - b.total_usd);
        return {
          hotel_id: h.hotelId,
          name: meta?.name ?? h.hotelId,
          address: meta?.address ?? "",
          stars: meta?.stars,
          guest_rating: meta?.rating,
          reviews: meta?.review_count,
          offers,
        };
      })
      .filter((h) => h.offers.length)
      .slice(0, s.maxResults);
    return { nights, sandbox: r.sandbox ?? this.sandbox, hotels };
  }

  async hotelInfo(hotelId: string): Promise<{ name: string; address: string }> {
    const r = await this.call<{ data: { name: string; address?: string; city?: string } }>(API, `/data/hotel?hotelId=${encodeURIComponent(hotelId)}`);
    return { name: r.data.name, address: [r.data.address, r.data.city].filter(Boolean).join(", ") };
  }

  /** Locks the rate and returns the final, bookable price and terms (stored for the approval). */
  async prebook(offerId: string, adults: number) {
    const r = await this.call<{
      data: { prebookId: string; hotelId: string; checkin: string; checkout: string; currency: string; price: number; priceDifferencePercent?: number; cancellationChanged?: boolean; roomTypes: { rates: Rate[] }[] };
    }>(BOOK, "/rates/prebook?timeout=30", { body: { offerId, usePaymentSdk: false }, timeoutMs: 45_000 });
    const d = r.data;
    const rate = d.roomTypes[0]?.rates[0];
    const c = cancelSummary(rate?.cancellationPolicies);
    const h = await this.hotelInfo(d.hotelId).catch(() => ({ name: d.hotelId, address: "" }));
    const q = {
      prebook_id: d.prebookId,
      hotel_id: d.hotelId,
      hotel_name: h.name,
      address: h.address,
      checkin: d.checkin,
      checkout: d.checkout,
      room: rate?.name ?? "",
      board: rate?.boardName ?? "",
      adults,
      price: d.price,
      currency: d.currency,
      refundable: c.refundable ? 1 : 0,
      free_cancel_until: c.freeUntil ?? null,
      cancel_terms: c.terms,
      taxes_note: rate ? taxesNote(rate) : "",
      sandbox: this.sandbox ? 1 : 0,
      created_at: Date.now(),
    };
    this.db
      .prepare(
        `INSERT OR REPLACE INTO hotel_quotes(prebook_id, hotel_id, hotel_name, address, checkin, checkout, room, board, adults, price, currency, refundable, free_cancel_until, cancel_terms, taxes_note, sandbox, created_at)
         VALUES(:prebook_id, :hotel_id, :hotel_name, :address, :checkin, :checkout, :room, :board, :adults, :price, :currency, :refundable, :free_cancel_until, :cancel_terms, :taxes_note, :sandbox, :created_at)`,
      )
      .run(q);
    return { ...q, price_changed_percent: d.priceDifferencePercent ?? 0, cancellation_changed: !!d.cancellationChanged };
  }

  quote(prebookId: string) {
    return this.db.prepare("SELECT * FROM hotel_quotes WHERE prebook_id = ?").get(prebookId) as
      | { prebook_id: string; hotel_name: string; address: string; checkin: string; checkout: string; room: string; board: string; adults: number; price: number; currency: string; refundable: number; free_cancel_until: string | null; cancel_terms: string; taxes_note: string; sandbox: number; created_at: number }
      | undefined;
  }

  async book(prebookId: string, holder: { firstName: string; lastName: string; email: string; phone: string }) {
    const q = this.quote(prebookId);
    if (!q) throw new Error("no quote with that prebook id; get one with hotel_quote first");
    // An idempotency key: a retried request can't book twice (the API answers 4005).
    const clientReference = `mormo-${prebookId}-${randomBytes(3).toString("hex")}`;
    const r = await this.call<{ data: { bookingId: string; status: string; price: number; currency: string; lastFreeCancellationDate?: string; hotel?: { name: string } } ; sandbox?: boolean }>(BOOK, "/rates/book", {
      body: {
        prebookId,
        clientReference,
        holder,
        guests: [{ occupancyNumber: 1, firstName: holder.firstName, lastName: holder.lastName, email: holder.email }],
        payment: { method: "ACC_CREDIT_CARD" },
      },
      timeoutMs: 120_000,
    });
    const d = r.data;
    this.db
      .prepare("INSERT OR REPLACE INTO hotel_bookings(booking_id, prebook_id, client_reference, hotel_name, checkin, checkout, price, currency, status, free_cancel_until, sandbox, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(d.bookingId, prebookId, clientReference, d.hotel?.name ?? q.hotel_name, q.checkin, q.checkout, d.price, d.currency, d.status, d.lastFreeCancellationDate ?? q.free_cancel_until, r.sandbox || q.sandbox ? 1 : 0, Date.now());
    return { booking_id: d.bookingId, status: d.status, hotel: d.hotel?.name ?? q.hotel_name, checkin: q.checkin, checkout: q.checkout, price: d.price, currency: d.currency, free_cancel_until: d.lastFreeCancellationDate ?? q.free_cancel_until, sandbox: !!(r.sandbox || q.sandbox) };
  }

  async status(bookingId: string) {
    const r = await this.call<{ data: { bookingId: string; status: string; hotelConfirmationCode?: string; price?: number; currency?: string; cancellationPolicies?: CancelPolicies } }>(BOOK, `/bookings/${encodeURIComponent(bookingId)}`);
    const d = r.data;
    this.db.prepare("UPDATE hotel_bookings SET status = ? WHERE booking_id = ?").run(d.status, bookingId);
    return { booking_id: d.bookingId, status: d.status, hotel_confirmation_code: d.hotelConfirmationCode ?? null, price: d.price, currency: d.currency };
  }

  async cancel(bookingId: string) {
    const r = await this.call<{ data: { bookingId: string; status: string; cancellation_fee?: number; refund_amount?: number; currency?: string } }>(BOOK, `/bookings/${encodeURIComponent(bookingId)}`, { method: "PUT", timeoutMs: 60_000 });
    this.db.prepare("UPDATE hotel_bookings SET status = ? WHERE booking_id = ?").run(r.data.status, bookingId);
    return r.data;
  }

  bookings() {
    return this.db.prepare("SELECT * FROM hotel_bookings ORDER BY checkin DESC LIMIT 30").all();
  }

  booking(bookingId: string) {
    return this.db.prepare("SELECT * FROM hotel_bookings WHERE booking_id = ?").get(bookingId) as
      | { booking_id: string; hotel_name: string; checkin: string; checkout: string; price: number; currency: string; status: string; free_cancel_until: string | null; sandbox: number }
      | undefined;
  }
}
