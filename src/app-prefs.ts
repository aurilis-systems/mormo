import { kvGet, kvSet, type DB } from "./db.js";
import { isZone } from "./time.js";
import { SENDER_DEFAULTS } from "./ui/sender-colors.js";

// The app chat's display settings, per user (docs/app-composer.md): the two sender colors, the
// zone the thread's times show in ("auto" is the device's own), and whether the local time is
// labelled with its city instead of "local". Display only: nothing here changes a message, a
// stored time or what Mormo sends. Kept on the server, so every device of a user shows the same.

export interface AppPrefs {
  colors: { you: string; mormo: string };
  /** "auto" for the browser's zone, else an IANA zone. */
  tz: string;
  /** Show the city name instead of "local". */
  city: boolean;
}

export const DEFAULT_PREFS: AppPrefs = { colors: { ...SENDER_DEFAULTS }, tz: "auto", city: false };

const COLOR = /^#[0-9a-fA-F]{6}$/;
const USER = /^[A-Za-z0-9_.-]{1,64}$/;
const key = (user: string) => {
  if (!USER.test(user)) throw new Error("bad user");
  return `app.prefs.${user}`;
};

export class PrefsError extends Error {}

/** A user's settings, defaults for anything unset or no longer valid. */
export function readPrefs(db: DB, user: string): AppPrefs {
  let v: Partial<AppPrefs> = {};
  try {
    v = JSON.parse(kvGet(db, key(user)) ?? "{}") as Partial<AppPrefs>;
  } catch {
    v = {};
  }
  const c = v.colors ?? DEFAULT_PREFS.colors;
  return {
    colors: { you: COLOR.test(c.you ?? "") ? c.you : DEFAULT_PREFS.colors.you, mormo: COLOR.test(c.mormo ?? "") ? c.mormo : DEFAULT_PREFS.colors.mormo },
    tz: typeof v.tz === "string" && (v.tz === "auto" || isZone(v.tz)) ? v.tz : "auto",
    city: v.city === true,
  };
}

/** Change some of a user's settings; anything malformed is refused whole. Returns them all. */
export function writePrefs(db: DB, user: string, patch: unknown): AppPrefs {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new PrefsError("bad settings");
  const p = patch as Record<string, unknown>;
  const next = readPrefs(db, user);
  if (p.colors !== undefined) {
    const c = p.colors as Record<string, unknown>;
    if (!c || typeof c !== "object") throw new PrefsError("bad colors");
    for (const who of ["you", "mormo"] as const) {
      if (c[who] === undefined) continue;
      if (typeof c[who] !== "string" || !COLOR.test(c[who])) throw new PrefsError("a color is six hex digits after #");
      next.colors[who] = c[who].toLowerCase();
    }
  }
  if (p.tz !== undefined) {
    if (typeof p.tz !== "string" || (p.tz !== "auto" && !isZone(p.tz)) || p.tz.length > 64) throw new PrefsError("unknown time zone");
    next.tz = p.tz;
  }
  if (p.city !== undefined) {
    if (typeof p.city !== "boolean") throw new PrefsError("bad city setting");
    next.city = p.city;
  }
  kvSet(db, key(user), JSON.stringify(next));
  return next;
}
