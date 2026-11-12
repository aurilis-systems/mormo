import { existsSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { type Config, readSecret, secretPath } from "../config.js";

// Traveller details for bookings. They live in secrets/traveller.json (mode 600,
// written by scripts/set-traveller.sh from the owner's own terminal) and are read
// by code at the moment a booking is made. The model only ever sees which fields are
// present, never the values: passport numbers and dates of birth don't belong in a
// conversation, logs, or a prompt.

const Passport = z.object({
  number: z.string().min(3),
  issuing_country: z.string().length(2).describe("ISO 3166-1 alpha-2, e.g. US"),
  expires_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const Traveller = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/).default("me"),
  title: z.enum(["mr", "ms", "mrs", "miss", "dr"]),
  given_name: z.string().min(1).describe("As on the passport"),
  family_name: z.string().min(1),
  born_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  gender: z.enum(["m", "f"]).describe("As airlines require it"),
  email: z.string().email(),
  phone_number: z.string().regex(/^\+\d{7,15}$/, "E.164, e.g. +18025551234"),
  passport: Passport.optional(),
  known_traveler_number: z.string().optional(),
  loyalty: z.array(z.object({ airline_iata: z.string().length(2), account_number: z.string().min(1) })).default([]),
  preferences: z
    .object({ seat: z.enum(["window", "aisle", "none"]).default("none"), notes: z.string().max(500).default("") })
    .default({ seat: "none", notes: "" }),
});

export const TravellerFile = z.object({ travellers: z.array(Traveller).min(1) });
export type TravellerT = z.infer<typeof Traveller>;

const FILE = "secrets/traveller.json";

export function loadTravellers(cfg: Config): TravellerT[] {
  if (!existsSync(secretPath(cfg, FILE))) return [];
  return TravellerFile.parse(JSON.parse(readSecret(cfg, FILE))).travellers;
}

/** What the model may know: who's on file and what's complete. No values except names and seat preference. */
export function profileSummary(cfg: Config) {
  if (!existsSync(secretPath(cfg, FILE))) return { on_file: false, setup: "The owner runs scripts/set-traveller.sh in their own terminal (from the pasiphae-mormo repo)." };
  let travellers: TravellerT[];
  try {
    travellers = loadTravellers(cfg);
  } catch (e) {
    return { on_file: true, valid: false, problem: e instanceof z.ZodError ? z.prettifyError(e) : "unreadable" };
  }
  const updated = statSync(secretPath(cfg, FILE)).mtime.toISOString().slice(0, 10);
  return {
    on_file: true,
    valid: true,
    updated,
    travellers: travellers.map((t) => {
      const days = t.passport ? Math.round((Date.parse(t.passport.expires_on) - Date.now()) / 86400_000) : null;
      return {
        id: t.id,
        name: `${t.given_name} ${t.family_name}`,
        domestic_ready: true,
        international_ready: !!t.passport && days !== null && days > 180,
        passport: t.passport ? (days! < 0 ? "expired" : days! < 180 ? `expires in ${days} days (many countries require 6 months' validity)` : "valid") : "not on file",
        known_traveler_number: t.known_traveler_number ? "on file" : "not on file",
        loyalty_programs: t.loyalty.map((l) => l.airline_iata),
        seat_preference: t.preferences.seat,
      };
    }),
  };
}
