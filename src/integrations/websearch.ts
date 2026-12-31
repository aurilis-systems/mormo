// Web search through SerpApi (https://serpapi.com/search-api): Google's results as data, from an
// account of the owner's, so looking things up doesn't depend on which model Mormo runs on.
// The same key does flights and hotels, and its searches are counted by the month.

export interface WebQuery {
  query: string;
  /** Only pages from the last day, week, month or year. */
  within?: "day" | "week" | "month" | "year";
}

/** What a search gives back, trimmed to what helps answer. Everything in it is third-party text. */
export interface WebResults {
  results: { title: string; url: string; date?: string; snippet?: string }[];
  /** Google's own direct answer, when it shows one. */
  answer?: { text: string; url?: string };
  /** The panel about one place or thing: address, phone and this week's hours. */
  about?: Record<string, string>;
  places?: { name: string; address?: string; hours?: string; phone?: string; rating?: number; url?: string }[];
  news?: { title: string; url: string; source?: string; date?: string }[];
}

type Json = Record<string, any>;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 600) : undefined);
const lean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const list = (v: unknown): Json[] => (Array.isArray(v) ? v : []);

/** "Mon Closed; Wed 11 AM–6 PM", from { monday: { opens, closes } }. */
function hours(h: unknown): string | undefined {
  if (!h || typeof h !== "object") return str(h);
  const days = Object.entries(h as Record<string, Json>).flatMap(([d, v]) => (str(v?.opens) ? [`${d.slice(0, 3)} ${v.opens}${str(v.closes) ? `–${v.closes}` : ""}`] : []));
  return days.length ? days.join("; ") : undefined;
}

export function parseResults(b: Json): WebResults {
  const kg = (b.knowledge_graph ?? {}) as Json;
  const about = lean({ name: str(kg.title), type: str(kg.type), description: str(kg.description), address: str(kg.address), phone: str(kg.phone), hours: hours(kg.hours), website: str(kg.website) });
  const a = (b.answer_box ?? {}) as Json;
  const answer = str(a.answer) ?? str(a.result) ?? str(a.snippet);
  const places = list(Array.isArray(b.local_results) ? b.local_results : b.local_results?.places);
  const some = <T>(v: T[]) => (v.length ? v : undefined);
  return lean({
    results: list(b.organic_results).flatMap((r) => (str(r.title) && str(r.link) ? [lean({ title: str(r.title)!, url: String(r.link), date: str(r.date), snippet: str(r.snippet) })] : [])).slice(0, 10),
    answer: answer ? lean({ text: answer, url: str(a.link) }) : undefined,
    about: Object.keys(about).length ? (about as Record<string, string>) : undefined,
    places: some(places.slice(0, 5).flatMap((p) => (str(p.title) ? [lean({ name: str(p.title)!, address: str(p.address), hours: hours(p.hours), phone: str(p.phone), rating: typeof p.rating === "number" ? p.rating : undefined, url: str(p.links?.website) })] : []))),
    news: some(list(b.top_stories).slice(0, 5).flatMap((n) => (str(n.title) && str(n.link) ? [lean({ title: str(n.title)!, url: String(n.link), source: str(n.source), date: str(n.date) })] : []))),
  });
}

/** Searches kept back each month for flights and hotels, which have no other source. */
export const RESERVE = 40;
const COUNT_FOR_MS = 10 * 60_000;

export class WebSearch {
  private left?: { n: number; at: number };
  constructor(
    readonly key: () => string | undefined,
    private get: typeof fetch = fetch,
    private now: () => number = () => Date.now(),
  ) {}

  get configured(): boolean {
    return !!this.key();
  }

  /** Searches left this month, or undefined if the account page didn't say. Asking is free. */
  private async remaining(key: string): Promise<number | undefined> {
    if (this.left && this.now() - this.left.at < COUNT_FOR_MS) return this.left.n;
    try {
      const res = await this.get(`https://serpapi.com/account.json?${new URLSearchParams({ api_key: key })}`, { signal: AbortSignal.timeout(5_000) });
      const n = ((await res.json()) as Json).total_searches_left;
      this.left = typeof n === "number" ? { n, at: this.now() } : undefined;
    } catch {
      this.left = undefined;
    }
    return this.left?.n;
  }

  async search(q: WebQuery): Promise<WebResults> {
    const key = this.key();
    if (!key) throw new Error("web search isn't set up here (secrets/serpapi-key)");
    const left = await this.remaining(key);
    if (left !== undefined && left <= RESERVE) throw new Error(`this month's searches are nearly used up; the last ${RESERVE} are kept for flights and hotels`);
    const p = new URLSearchParams({ engine: "google", q: q.query, hl: "en", gl: "us", api_key: key });
    if (q.within) p.set("tbs", `qdr:${q.within[0]}`);
    const res = await this.get(`https://serpapi.com/search.json?${p}`, { signal: AbortSignal.timeout(30_000) });
    const body = (await res.json().catch(() => ({}))) as Json;
    if (this.left) this.left.n--;
    // "No results" comes back as an error with a 200.
    if (res.ok && /hasn't returned any results/i.test(String(body.error))) return { results: [] };
    if (!res.ok || body.error) throw new Error(`web search failed: ${str(body.error) ?? `HTTP ${res.status}`}`);
    return parseResults(body);
  }
}
