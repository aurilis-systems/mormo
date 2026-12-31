import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Pbf } from "./pbf.js";

// Mormo's own index of places: names, kinds, addresses, phones, websites and hours, from
// OpenStreetMap (© OpenStreetMap contributors, ODbL). Built by the data worker (worker.ts) and only
// read by Mormo. Volunteers keep it, so a shop can be missing or have closed: the website is where
// to confirm.

export interface Place {
  name: string;
  kind: string;
  address?: string;
  area?: string;
  phone?: string;
  website?: string;
  /** In OSM's own notation: "Mo-Fr 09:00-17:00; Su off". */
  hours?: string;
  lat: number;
  lon: number;
}

const KIND_KEYS = ["amenity", "shop", "tourism", "leisure", "office", "healthcare", "craft", "aeroway", "historic", "club"] as const;
const KEYS = new Set<string>([...KIND_KEYS, "place"]);
/** Tagged like places, but nobody looks them up by name. */
const DULL = new Set(["parking", "parking_space", "bench", "waste_basket", "bicycle_parking", "vending_machine", "toilets", "drinking_water", "post_box", "recycling", "shelter", "pitch", "swimming_pool", "playground", "picnic_table", "information", "artwork", "gate", "taxiway", "runway", "apron", "parking_position", "holding_position", "yes", "no", "vacant", "grave_yard", "hunting_stand", "loading_dock", "memorial", "milestone"]);
/** What people call things OSM has its own word for. */
const ALSO: Record<string, string> = {
  hairdresser: "barber barbershop hair salon haircut", books: "bookstore bookshop", cafe: "coffee shop", fast_food: "restaurant takeout", supermarket: "grocery store", convenience: "bodega deli corner store",
  car_rental: "rental car", cinema: "movie theater movies", theatre: "theater", erotic: "adult sex toy shop", bar: "bar drinks", pub: "bar", clinic: "doctor urgent care", doctors: "doctor clinic", dentist: "dental",
  hotel: "hotel", motel: "hotel motel", fuel: "gas station", bank: "bank branch", pharmacy: "drugstore pharmacy", chemist: "drugstore", laundry: "laundromat", dry_cleaning: "dry cleaner", fitness_centre: "gym", sports_centre: "gym",
  alcohol: "liquor wine store", wine: "wine store", electronics: "electronics store", mobile_phone: "phone store", hardware: "hardware store", doityourself: "hardware store", clothes: "clothing store", aerodrome: "airport", terminal: "airport terminal",
  veterinary: "vet animal hospital", police: "police station", post_office: "post office usps", townhall: "city hall", nightclub: "club dancing", attraction: "attraction", place_of_worship: "church temple mosque synagogue", ice_cream: "ice cream", music_venue: "live music concert",
};

const STATES: Record<string, string> = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct", delaware: "de", "district of columbia": "dc", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id", illinois: "il", indiana: "in", iowa: "ia", kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn", mississippi: "ms", missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv", "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny", "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or", pennsylvania: "pa", "puerto rico": "pr", "rhode island": "ri", "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", "us virgin islands": "vi", utah: "ut", vermont: "vt", virginia: "va", washington: "wa", "west virginia": "wv", wisconsin: "wi", wyoming: "wy",
};
/** The state files to fetch, as their names are written on download.geofabrik.de. */
export const STATE_NAMES = Object.keys(STATES).map((s) => s.replaceAll(" ", "-"));

const SAME: Record<string, string> = { saint: "st", street: "st", avenue: "ave", boulevard: "blvd", road: "rd", drive: "dr", highway: "hwy", mount: "mt", fort: "ft", north: "n", south: "s", east: "e", west: "w", theatre: "theater", centre: "center", and: "", the: "", barbershop: "barber", barbershops: "barber", barbers: "barber" };

/** Words as both the index and a query spell them: no accents or punctuation, "St" for "Street" and "Saint". */
export function words(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'’.]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((w) => SAME[w] ?? w)
    .filter(Boolean);
}
const norm = (s: string) => words(s).join(" ");

const LOCAL = new Set(["neighbourhood", "suburb", "quarter", "borough"]);
const TOWN = new Set(["city", "town", "village", "hamlet"]);
const KM_PER_DEG = 111.2;
interface Locality {
  name: string;
  local: boolean;
  city: boolean;
  lat: number;
  lon: number;
}

/** Localities in tenth-of-a-degree squares, to find the ones near a place. */
class Nearby {
  private cells = new Map<string, Locality[]>();
  add(l: Locality): void {
    const k = `${Math.floor(l.lat * 10)},${Math.floor(l.lon * 10)}`;
    (this.cells.get(k) ?? this.cells.set(k, []).get(k)!).push(l);
  }
  /** Its neighbourhoods, its town, and the city it's in or by. */
  of(lat: number, lon: number): string[] {
    const y = Math.floor(lat * 10), x = Math.floor(lon * 10);
    const near: { l: Locality; km: number }[] = [];
    for (let dy = -2; dy <= 2; dy++) for (let dx = -3; dx <= 3; dx++) for (const l of this.cells.get(`${y + dy},${x + dx}`) ?? []) near.push({ l, km: Math.hypot(l.lat - lat, (l.lon - lon) * Math.cos((lat * Math.PI) / 180)) * KM_PER_DEG });
    near.sort((a, b) => a.km - b.km);
    const names = [...near.filter((n) => n.l.local && n.km < 2.5).slice(0, 3), ...near.filter((n) => !n.l.local && n.km < 8).slice(0, 2), ...near.filter((n) => n.l.city && n.km < 25).slice(0, 1)].map((n) => n.l.name);
    return [...new Set(names)];
  }
}

export function openForBuild(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
    CREATE TABLE places(id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, address TEXT, area TEXT, phone TEXT, website TEXT, hours TEXT, lat REAL, lon REAL, rank INTEGER);
    CREATE VIRTUAL TABLE find USING fts5(name, kind, area, content='', tokenize='unicode61');`);
  return db;
}

/** Add one state's places from its map file. */
export function addState(db: DatabaseSync, pbfFile: string, state: string): number {
  const abbr = STATES[state.replaceAll("-", " ")];
  if (!abbr) throw new Error(`not a state: ${state}`);
  const p = new Pbf(pbfFile);
  try {
    type Raw = { tags: Record<string, string>; at?: [number, number]; node?: number; way?: number };
    const raw: Raw[] = [];
    const kindOf = (t: Record<string, string>) => KIND_KEYS.map((k) => t[k]).find((v) => v && !DULL.has(v));
    p.elements((t) => !!t.name && (!!kindOf(t) || LOCAL.has(t.place!) || TOWN.has(t.place!)), KEYS, (e) => {
      raw.push({ tags: e.tags, at: e.lat !== undefined ? [e.lat, e.lon!] : undefined, node: e.type === "way" ? e.first : undefined, way: e.type === "relation" ? e.first : undefined });
    });
    const starts = p.waysFirstNode(new Set(raw.flatMap((r) => (r.way !== undefined ? [r.way] : []))));
    for (const r of raw) if (r.way !== undefined) r.node = starts.get(r.way);
    const pos = p.positions(new Set(raw.flatMap((r) => (r.node !== undefined ? [r.node] : []))));
    const nearby = new Nearby();
    for (const r of raw) {
      if (r.node !== undefined) r.at = pos.get(r.node);
      const kind = r.tags.place;
      if (r.at && kind && !/trailer|mobile home|rv (?:park|resort)|apartments|condo/i.test(r.tags.name!) && (LOCAL.has(kind) || TOWN.has(kind))) nearby.add({ name: r.tags.name!, local: LOCAL.has(kind), city: kind === "city", lat: r.at[0], lon: r.at[1] });
    }
    const row = db.prepare("INSERT INTO places(name, kind, address, area, phone, website, hours, lat, lon, rank) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const fts = db.prepare("INSERT INTO find(rowid, name, kind, area) VALUES(?, ?, ?, ?)");
    let n = 0;
    db.exec("BEGIN");
    for (const { tags: t, at } of raw) {
      const kind = kindOf(t);
      if (!kind || !at) continue;
      const street = [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" ");
      const near = nearby.of(at[0], at[1]);
      const address = street ? [street, t["addr:city"] ?? near.at(-1), [abbr.toUpperCase(), t["addr:postcode"]].filter(Boolean).join(" ")].filter(Boolean).join(", ") : null;
      const web = site(t.website ?? t["contact:website"] ?? t.url);
      const phone = t.phone ?? t["contact:phone"] ?? null;
      const said = kind.replaceAll("_", " ");
      const id = row.run(t.name!, said, address, [...near, abbr.toUpperCase()].join(", "), phone, web, t.opening_hours ?? null, at[0], at[1], (web ? 2 : 0) + (phone ? 1 : 0) + (t.opening_hours ? 1 : 0) + (t.wikidata ? 1 : 0)).lastInsertRowid;
      fts.run(id, norm([t.name, t.alt_name, t.short_name, t.old_name, t.brand, t.operator].filter(Boolean).join(" ")), norm(`${said} ${ALSO[kind] ?? ""} ${(t.cuisine ?? "").replaceAll("_", " ")}`), norm(`${street} ${t["addr:city"] ?? ""} ${near.join(" ")} ${state} ${abbr}`));
      n++;
    }
    db.exec("COMMIT");
    return n;
  } finally {
    p.close();
  }
}

/** Words that say what's asked about a place, not which place. */
export const ASKED = new Set("hours hour open opens opening closed closing close closes closure time times today tonight now tomorrow phone number telephone contact address location located where near nearby around best good top reviews review menu reservation reservations booking walkin schedule calendar website official site directions check checkin checkout late night early morning is are does do a an of in at on to for my me what when this week weekend permanently still shop shops store stores place places restaurants eve day year years new_years christmas thanksgiving dinner lunch breakfast brunch late 24 7 city center".split(" "));
/** What's on there: kept for a kind of place ("bars with live music"), where dropping it would change the question. */
const EVENT = new Set("live music jazz comedy show shows showtimes concert concerts event events tickets ticket trio band dj party tonight".split(" "));
const WHEN = new Set("january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday jan feb mar apr jun jul aug sep sept oct nov dec mon tue wed thu fri sat sun".split(" "));
/** Short names people type for areas the map spells out. */
const AREAS: [RegExp, string][] = [
  [/\bNYC\b/gi, "New York"], [/\bBed[- ]?Stuy\b/gi, "Bedford-Stuyvesant"], [/\bLES\b/g, "Lower East Side"], [/\bUES\b/g, "Upper East Side"], [/\bUWS\b/g, "Upper West Side"], [/\bFiDi\b/gi, "Financial District"],
  [/\bSF\b/g, "San Francisco"], [/\bPhilly\b/gi, "Philadelphia"], [/\bVegas\b/gi, "Las Vegas"], [/\bNOLA\b/gi, "New Orleans"], [/\bLas Las\b/g, "Las"],
];
/** Asked about, but often part of a name too: tried with them first. */
const MAYBE = new Set("shop shops store stores place places dinner lunch breakfast brunch city center day night late early restaurants top good best".split(" "));

/** Too common in addresses to say two places are the same one. */
const VAGUE = new Set(["n", "s", "e", "w", "st", "ave", "blvd", "rd", "dr", "hwy", ...Object.values(STATES)]);

/** Mappers write "www.x.com" and "https://a.com; https://b.com" too. */
function site(s: string | null | undefined): string | null {
  const first = s?.split(/[;\s]/)[0];
  if (!first) return null;
  try {
    const u = new URL(/^https?:/i.test(first) ? first : `https://${first}`);
    return /^https?:$/.test(u.protocol) && u.hostname.includes(".") ? u.href : null;
  } catch {
    return null;
  }
}

const SHOWN = ["name", "kind", "address", "area", "phone", "website", "hours", "lat", "lon"] as const;
const shown = (r: Place) => Object.fromEntries(SHOWN.flatMap((k) => (r[k] === null ? [] : [[k, r[k]]]))) as unknown as Place;

const STATE_OF = Object.fromEntries(Object.entries(STATES).map(([name, abbr]) => [abbr.toUpperCase(), name]));

export class Places {
  constructor(private file: string) {}

  /** Opened for each search: the worker replaces the whole file, and an open one would stay the old one. */
  private open(): DatabaseSync | undefined {
    if (!existsSync(this.file)) return undefined;
    return new DatabaseSync(this.file, { readOnly: true });
  }

  /**
   * Places a query plainly names ("Miss Ada Fort Greene hours"), or kinds of place in an area it
   * names ("bookstores Lower East Side"). Every word that says which place must match, and at least
   * one has to be in the place's own name or kind. Otherwise nothing: a wrong place is worse than none.
   */
  search(query: string, limit = 5): Place[] {
    const db = this.open();
    if (!db) return [];
    try {
      // Dates first: "December 11 2026", and a day's number only beside its month.
      const all = words(AREAS.reduce((q, [re, s]) => q.replace(re, s), query)).filter((w, i, l) => !/^20[2-3]\d$/.test(w) && !WHEN.has(w) && !(/^\d{1,2}$/.test(w) && WHEN.has(l[i - 1] ?? "")));
      const strict = all.filter((w) => !ASKED.has(w) || MAYBE.has(w));
      const loose = all.filter((w) => !ASKED.has(w));
      const plain = loose.filter((w) => !EVENT.has(w));
      for (const ws of [strict, loose, plain]) {
        if (!ws.length) continue;
        const rows = this.match(db, [...new Set(ws)], limit, ws.length === loose.length || ws === strict);
        if (rows.length) return rows;
      }
      return this.inside(db, all, limit);
    } finally {
      db.close();
    }
  }

  /**
   * For a query that says more than which place ("Joe's Pub New York dinner show"): a place whose whole
   * name, two words or more, starts it, and whose town or street the rest of it mentions, or which is the
   * only one in the country with a name that long. A name further in
   * is often a different place ("Arlo hotel Chelsea" isn't the Hotel Chelsea).
   */
  private inside(db: DatabaseSync, all: string[], limit: number): Place[] {
    const ws = [...new Set(all)];
    if (ws.length < 3) return [];
    const rows = db
      .prepare(`SELECT p.*, bm25(find, 10, 0, 1) AS score FROM find JOIN places p ON p.id = find.rowid WHERE find MATCH ? ORDER BY score LIMIT 400`)
      .all(`name : (${ws.map((w) => `"${w}"`).join(" OR ")})`) as unknown as (Place & { score: number })[];
    const query = ` ${all.join(" ")} `;
    return rows
      .flatMap((r) => {
        const name = words(r.name);
        if (name.length < 2 || name.every((w) => ASKED.has(w)) || !query.startsWith(` ${name.join(" ")} `)) return [];
        const rest = new Set(query.replace(` ${name.join(" ")} `, " ").trim().split(" "));
        const area = new Set(words(`${r.area ?? ""} ${r.address ?? ""} ${STATE_OF[r.area?.slice(-2) ?? ""] ?? ""}`).filter((w) => !VAGUE.has(w)));
        // A name that's only an area ("Lower Manhattan") is what the query is near, not what it's about.
        if (name.every((w) => area.has(w))) return [];
        const shared = [...rest].filter((w) => area.has(w)).length;
        return shared || name.length > 2 ? [{ r, name, shared }] : [];
      })
      .filter((x, _, l) => x.shared || l.length === 1)
      .sort((a, b) => b.name.length - a.name.length || b.shared - a.shared || a.r.score - b.r.score)
      .filter((x, _, l) => x.name.length === l[0]!.name.length)
      .slice(0, limit)
      .map((x) => shown(x.r));
  }

  private match(db: DatabaseSync, ws: string[], limit: number, kinds: boolean): Place[] {
    const term = (w: string) => (w.length > 3 && w.endsWith("s") ? `("${w}" OR "${w.slice(0, -1)}")` : `"${w}"`);
    const rows = db
      .prepare(`SELECT p.*, bm25(find, 10, 4, 1) AS score FROM find JOIN places p ON p.id = find.rowid WHERE find MATCH ? ORDER BY score - 0.4 * p.rank LIMIT 60`)
      .all(ws.map(term).join(" AND ")) as unknown as (Place & { score: number })[];
    const has = (text: string, w: string) => text.split(" ").some((x) => x === w || x === w.replace(/s$/, "") || `${x}s` === w);
    return rows
      .map((r) => {
        const name = norm(r.name);
        const nameWords = [...new Set(name.split(" "))];
        const [street = "", ...town] = (r.address ?? "").split(", ");
        // Its state spelled out too: people write "Vermont", the row says VT.
        const around = norm(`${r.area ?? ""} ${town.join(" ")} ${STATE_OF[r.area?.slice(-2) ?? ""] ?? ""}`);
        const area = `${around} ${norm(street)}`;
        const kind = norm(`${r.kind} ${ALSO[r.kind.replaceAll(" ", "_")] ?? ""}`);
        // Which place: the words the area doesn't account for.
        const which = ws.filter((w) => !has(area, w));
        // "Lunatico" is enough for "Bar Lunatico", and "Keens" for a steakhouse of that name.
        const own = nameWords.filter((w) => !has(kind, w));
        const share = (l: string[]) => (l.length ? l.filter((w) => ws.includes(w)).length / l.length : 0);
        const whole = share(nameWords);
        const named = Math.max(whole, share(own));
        const byKind = kinds && which.length > 0 && which.every((w) => has(kind, w)) && ws.length > which.length;
        // By its town, not its street: "Main Street Diner" names no place to look in.
        const located = ws.some((w) => has(around, w));
        return { r, named, whole, located, long: nameWords.length > 2, ok: which.length > 0 && (byKind || (named >= 0.6 && which.every((w) => has(name, w) || has(kind, w)))) };
      })
      .filter((x) => x.ok)
      // Without its town, a name could be anyone's: only a long one that's the only one there is.
      .filter((x, _, l) => x.located || (x.long && l.length === 1))
      // A shop called Wine Library isn't the library. Equally good: one with a site to confirm on first.
      .sort((a, b) => b.named - a.named || b.whole - a.whole || Number(!!b.r.website) - Number(!!a.r.website) || a.r.score - b.r.score)
      .slice(0, limit)
      .map(({ r }) => shown(r));
  }
}
