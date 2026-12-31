import { join } from "node:path";
import type { DB } from "../db.js";
import { DATASETS, type DatasetName, readManifest } from "../data/manifest.js";
import { Places } from "../data/places.js";
import { Reference, type Entry } from "../data/reference.js";
import { log } from "../log.js";
import { registryFor, searchCode, type CodeHit, type Registry } from "./code-registries.js";
import type { WebQuery, WebResults, WebSearch } from "./websearch.js";

// What search_web runs (docs/own-search.md): a recent answer to the same search, then sources of our
// own (map data, Wikipedia, GitHub, npm, PyPI), and Google last, because its searches are counted.
// Each of ours answers only when it plainly has the thing asked for.

export const SEARCH_CACHE_SCHEMA = `
CREATE TABLE IF NOT EXISTS search_cache (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);`;

export interface SearchQuery extends WebQuery {
  /** auto: our own sources, then Google. */
  where?: "auto" | "google" | Registry;
}
export interface OwnResults {
  from: string;
  note?: string;
  places?: { name: string; kind: string; address?: string; area?: string; phone?: string; website?: string; hours?: string }[];
  about?: Entry;
  code?: CodeHit[];
}

const HOUR = 3600_000;
/** Asked for what only Google has: a ranking, prices, opinions, news, or a page that isn't the place's own. */
const NEEDS_GOOGLE = /\b(best|top|review(s|ed)?|rating|price[sd]?|cost|cheap(est)?|news|vs|versus|why|how|compare|parking|jobs?|salary|closed permanently|permanently closed|still open|closing down|flights?|stock)\b/i;

export class OwnSearch {
  private places: Places;
  private reference: Reference;
  constructor(
    private db: DB,
    private google: Pick<WebSearch, "configured" | "search">,
    private dir: string,
    private now: () => number = () => Date.now(),
    private get: typeof fetch = fetch,
  ) {
    this.places = new Places(join(dir, DATASETS.places.file));
    this.reference = new Reference(join(dir, DATASETS.reference.file));
  }

  get configured(): boolean {
    return this.google.configured;
  }

  async search(q: SearchQuery): Promise<OwnResults | WebResults> {
    const where = q.where ?? "auto";
    if (where === "auto" || where === "google") {
      const kept = this.cached(q);
      if (kept) return kept;
    }
    if (where !== "google" && !q.within) {
      const own = await this.own(q.query, where);
      if (own) return own;
      if (where !== "auto") return { from: where, note: "Nothing by that name there. Try other words, or where: google.", code: [] };
    }
    const r = await this.google.search({ query: q.query, within: q.within });
    // News goes stale first. An empty answer may be Google's hiccup, so it isn't kept.
    if (r.results.length) this.keep(q, r, r.news || q.within === "day" ? HOUR : 12 * HOUR);
    return r;
  }

  private async own(query: string, where: "auto" | Registry): Promise<OwnResults | undefined> {
    const registry = where === "auto" ? registryFor(query) : where;
    if (registry) {
      const code = await searchCode(registry, query, this.get).catch((e) => {
        log.warn("search: a registry didn't answer", { registry, error: String(e).slice(0, 200) });
        return [];
      });
      return code.length ? { from: { github: "GitHub", npm: "npm", pypi: "PyPI" }[registry], code } : undefined;
    }
    if (NEEDS_GOOGLE.test(query)) return undefined;
    // A damaged data file must never take search down with it.
    try {
      const found = this.places.search(query);
      // Without a site to confirm on, volunteers' data alone isn't enough to send someone somewhere.
      if (found.length && found[0]!.website)
        return {
          from: this.source("places"),
          note: "Kept by volunteers, so hours can be out of date and a place may have closed: open its website before stating hours or that it's open. If these aren't the places meant, or that isn't enough, search again with where: google.",
          places: found.map(({ lat: _lat, lon: _lon, ...p }) => p),
        };
      const about = this.reference.find(query);
      if (about && (about.website || /^\s*(who|what)\b/i.test(query))) return { from: this.source("reference"), note: "The wikipedia tool has the whole article, and article is the live one. Its official site is the place for phone numbers, hours and anything current. If this isn't what was meant, search again with where: google.", about };
    } catch (e) {
      log.error("search: our own data couldn't be read", { error: String(e) });
    }
    return undefined;
  }

  private source(name: DatasetName): string {
    const at = readManifest(this.dir)[name]?.at;
    return `${name === "places" ? "Our map data (© OpenStreetMap contributors)" : "Our copy of Wikipedia"}${at ? `, from ${new Date(at).toISOString().slice(0, 10)}` : ""}`;
  }

  private key(q: SearchQuery): string {
    return `${q.within ?? ""}|${q.query.trim().toLowerCase().replace(/\s+/g, " ")}`;
  }

  private cached(q: SearchQuery): WebResults | undefined {
    const row = this.db.prepare("SELECT body FROM search_cache WHERE key = ? AND expires_at > ?").get(this.key(q), this.now()) as { body: string } | undefined;
    return row && (JSON.parse(row.body) as WebResults);
  }

  private keep(q: SearchQuery, r: WebResults, ms: number): void {
    this.db.prepare("DELETE FROM search_cache WHERE expires_at <= ?").run(this.now());
    this.db.prepare("INSERT OR REPLACE INTO search_cache(key, body, expires_at) VALUES(?, ?, ?)").run(this.key(q), JSON.stringify(r), this.now() + ms);
  }
}
