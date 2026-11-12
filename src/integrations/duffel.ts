import { existsSync } from "node:fs";
import { type Config, readSecret, secretPath } from "../config.js";

// Duffel: live airline offers (and, later, booking) through one API. Search is free;
// orders cost money and are not implemented here yet. Every booking will go through
// the approval flow. The token is read lazily, so adding it needs no restart.

const BASE = "https://api.duffel.com";

export interface FlightQuery {
  origin: string;
  destination: string;
  departDate: string;
  returnDate?: string;
  adults: number;
  cabin?: "economy" | "premium_economy" | "business" | "first";
  maxConnections?: number;
  departAfter?: string;
  departBefore?: string;
}

interface Segment {
  departing_at: string;
  arriving_at: string;
  origin: { iata_code: string };
  destination: { iata_code: string };
  marketing_carrier?: { name?: string; iata_code?: string };
  marketing_carrier_flight_number?: string;
  operating_carrier?: { name?: string };
  duration?: string;
}

interface Offer {
  id: string;
  total_amount: string;
  total_currency: string;
  expires_at?: string;
  live_mode?: boolean;
  owner?: { name?: string };
  total_emissions_kg?: string;
  conditions?: {
    refund_before_departure?: { allowed?: boolean; penalty_amount?: string; penalty_currency?: string } | null;
    change_before_departure?: { allowed?: boolean; penalty_amount?: string; penalty_currency?: string } | null;
  };
  slices: { duration?: string; segments: Segment[] }[];
}

const dur = (iso?: string) => {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/.exec(iso ?? "");
  if (!m) return iso ?? "";
  const h = Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0);
  return `${h}h${String(Number(m[3] ?? 0)).padStart(2, "0")}m`;
};

export class Duffel {
  constructor(private cfg: Config, private tokenFile: string) {}

  get configured(): boolean {
    return existsSync(secretPath(this.cfg, this.tokenFile));
  }

  /** A live token (real fares, real bookings), not a test one. */
  get live(): boolean {
    return this.configured && readSecret(this.cfg, this.tokenFile).startsWith("duffel_live_");
  }

  private async call<T>(path: string, init?: RequestInit): Promise<{ data: T }> {
    if (!this.configured) throw new Error("Duffel isn't connected yet (no API token on the server)");
    const res = await fetch(BASE + path, {
      ...init,
      headers: {
        Authorization: `Bearer ${readSecret(this.cfg, this.tokenFile)}`,
        "Duffel-Version": "v2",
        Accept: "application/json",
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip",
      },
      signal: AbortSignal.timeout(70_000),
    });
    const body = (await res.json().catch(() => ({}))) as { data: T; errors?: { message?: string; title?: string }[] };
    if (!res.ok) {
      const msg = body.errors?.map((e) => e.message ?? e.title).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Duffel: ${msg} (request ${res.headers.get("x-request-id") ?? "?"})`);
    }
    return body;
  }

  async places(query: string) {
    const r = await this.call<{ type: string; name: string; iata_code?: string; city_name?: string; iata_country_code?: string }[]>(
      `/places/suggestions?query=${encodeURIComponent(query)}`,
    );
    return r.data.slice(0, 10).map((p) => ({ type: p.type, name: p.name, code: p.iata_code, city: p.city_name, country: p.iata_country_code }));
  }

  async searchFlights(q: FlightQuery, maxResults = 8) {
    const window = q.departAfter || q.departBefore ? { departure_time: { from: q.departAfter ?? "00:00", to: q.departBefore ?? "23:59" } } : {};
    const slices = [{ origin: q.origin.toUpperCase(), destination: q.destination.toUpperCase(), departure_date: q.departDate, ...window }];
    if (q.returnDate) slices.push({ origin: q.destination.toUpperCase(), destination: q.origin.toUpperCase(), departure_date: q.returnDate });
    const r = await this.call<{ offers: Offer[]; live_mode?: boolean }>(`/air/offer_requests?return_offers=true&supplier_timeout=20000`, {
      method: "POST",
      body: JSON.stringify({
        data: {
          slices,
          passengers: Array.from({ length: q.adults }, () => ({ type: "adult" })),
          cabin_class: q.cabin ?? "economy",
          max_connections: q.maxConnections ?? 1,
        },
      }),
    });
    const offers = [...(r.data.offers ?? [])].sort((a, b) => Number(a.total_amount) - Number(b.total_amount));
    const pen = (c?: { allowed?: boolean; penalty_amount?: string; penalty_currency?: string } | null) =>
      !c ? "unknown" : !c.allowed ? "not allowed" : c.penalty_amount && Number(c.penalty_amount) > 0 ? `fee ${c.penalty_amount} ${c.penalty_currency}` : "free";
    return {
      test_mode: r.data.live_mode === false,
      offers_found: offers.length,
      offers: offers.slice(0, maxResults).map((o) => ({
        offer_id: o.id,
        price: `${o.total_amount} ${o.total_currency}`,
        airline: o.owner?.name,
        expires_at: o.expires_at,
        refund: pen(o.conditions?.refund_before_departure),
        change: pen(o.conditions?.change_before_departure),
        co2_kg: o.total_emissions_kg,
        slices: o.slices.map((s) => ({
          duration: dur(s.duration),
          stops: s.segments.length - 1,
          // Local times at each airport, as Duffel gives them.
          flights: s.segments.map(
            (g) =>
              `${g.marketing_carrier?.iata_code ?? ""}${g.marketing_carrier_flight_number ?? ""} ${g.origin.iata_code} ${g.departing_at.slice(0, 16).replace("T", " ")} → ${g.destination.iata_code} ${g.arriving_at.slice(0, 16).replace("T", " ")}${g.operating_carrier?.name && g.operating_carrier.name !== g.marketing_carrier?.name ? ` (operated by ${g.operating_carrier.name})` : ""}`,
          ),
        })),
      })),
    };
  }
}
