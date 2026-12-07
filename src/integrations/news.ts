import type { DB } from "../db.js";
import { publicFetch } from "../net.js";

// Headlines straight from the outlets' own RSS/Atom feeds: timestamped, attributed, and
// free of the SEO sites web search turns up. Optional Guardian Open Platform key for the
// full text of Guardian articles. The feed list lives in the database so the owner can
// change it by asking.

export const NEWS_SCHEMA = `
CREATE TABLE IF NOT EXISTS news_feeds (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  topic TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1
);
`;

/** Checked reachable from the owner's server. AP, Reuters and Politico block or dropped RSS. */
export const DEFAULT_FEEDS: { name: string; topic: string; url: string }[] = [
  { name: "NYT", topic: "top", url: "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml" },
  { name: "NYT World", topic: "world", url: "https://rss.nytimes.com/services/xml/rss/nyt/World.xml" },
  { name: "NYT Politics", topic: "us", url: "https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml" },
  { name: "NYT Business", topic: "business", url: "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml" },
  { name: "NYT Technology", topic: "tech", url: "https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml" },
  { name: "BBC World", topic: "world", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { name: "BBC US & Canada", topic: "us", url: "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml" },
  { name: "BBC Business", topic: "business", url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
  { name: "BBC Technology", topic: "tech", url: "https://feeds.bbci.co.uk/news/technology/rss.xml" },
  { name: "NPR", topic: "top", url: "https://feeds.npr.org/1001/rss.xml" },
  { name: "Guardian World", topic: "world", url: "https://www.theguardian.com/world/rss" },
  { name: "Guardian US", topic: "us", url: "https://www.theguardian.com/us-news/rss" },
  { name: "WSJ World", topic: "world", url: "https://feeds.a.dj.com/rss/RSSWorldNews.xml" },
  { name: "WSJ Markets", topic: "markets", url: "https://feeds.a.dj.com/rss/RSSMarketsMain.xml" },
  { name: "Bloomberg Markets", topic: "markets", url: "https://feeds.bloomberg.com/markets/news.rss" },
  { name: "The Economist", topic: "world", url: "https://www.economist.com/latest/rss.xml" },
  { name: "Semafor", topic: "top", url: "https://www.semafor.com/rss.xml" },
  { name: "Al Jazeera", topic: "world", url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { name: "Ars Technica", topic: "tech", url: "https://feeds.arstechnica.com/arstechnica/index" },
  { name: "The Verge", topic: "tech", url: "https://www.theverge.com/rss/index.xml" },
  { name: "TechCrunch", topic: "tech", url: "https://techcrunch.com/feed/" },
  { name: "Hacker News", topic: "tech", url: "https://hnrss.org/frontpage" },
  { name: "CoinDesk", topic: "crypto", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { name: "SpaceNews", topic: "space", url: "https://spacenews.com/feed/" },
  { name: "NASA", topic: "space", url: "https://www.nasa.gov/news-release/feed/" },
];

export function seedFeeds(db: DB): void {
  if ((db.prepare("SELECT COUNT(*) AS n FROM news_feeds").get() as { n: number }).n) return;
  const ins = db.prepare("INSERT OR IGNORE INTO news_feeds(name, topic, url) VALUES(?, ?, ?)");
  for (const f of DEFAULT_FEEDS) ins.run(f.name, f.topic, f.url);
}

export interface Headline {
  source: string;
  topic: string;
  title: string;
  link: string;
  published: number;
  summary: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeText(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
      e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? m),
    )
    // Many feeds escape their HTML, so tags only appear after decoding.
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
  return m?.[1];
}

/** RSS 2.0 items and Atom entries. Tolerant of the usual feed sloppiness. */
export function parseFeed(xml: string, source: string, topic: string): Headline[] {
  const out: Headline[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  for (const b of blocks) {
    const title = decodeText(tag(b, "title") ?? "");
    let link = decodeText(tag(b, "link") ?? "");
    if (!link) link = /<link[^>]*href="([^"]+)"/i.exec(b)?.[1] ?? "";
    const when = tag(b, "pubDate") ?? tag(b, "published") ?? tag(b, "updated") ?? tag(b, "dc:date") ?? "";
    const published = Date.parse(decodeText(when));
    const summary = decodeText(tag(b, "description") ?? tag(b, "summary") ?? tag(b, "content") ?? "").slice(0, 400);
    if (!title || !/^https?:\/\//.test(link)) continue;
    out.push({ source, topic, title, link, published: Number.isFinite(published) ? published : 0, summary });
  }
  return out;
}

export class News {
  private cache = new Map<string, { at: number; items: Headline[] }>();

  constructor(private db: DB, private guardianKey?: () => string | undefined) {}

  feeds(): { id: number; name: string; topic: string; url: string }[] {
    return this.db.prepare("SELECT id, name, topic, url FROM news_feeds WHERE active = 1 ORDER BY topic, name").all() as { id: number; name: string; topic: string; url: string }[];
  }

  private async fetchFeed(f: { name: string; topic: string; url: string }): Promise<Headline[]> {
    const c = this.cache.get(f.url);
    if (c && Date.now() - c.at < 10 * 60_000) return c.items;
    // Public addresses only, at every redirect: a feed URL can't reach the server's own services.
    const res = await publicFetch(f.url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; mormo-news/1.0)", Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new Error(`${f.name}: HTTP ${res.status}`);
    const xml = (await res.text()).slice(0, 5_000_000);
    const items = parseFeed(xml, f.name, f.topic);
    this.cache.set(f.url, { at: Date.now(), items });
    return items;
  }

  /** Recent headlines across the chosen feeds, newest first, deduplicated by link and title. */
  async headlines(o: { topics?: string[]; sources?: string[]; query?: string; sinceHours: number; max: number }): Promise<{ items: Headline[]; failed: string[] }> {
    const feeds = this.feeds().filter(
      (f) => (!o.topics?.length || o.topics.includes(f.topic)) && (!o.sources?.length || o.sources.some((s) => f.name.toLowerCase().includes(s.toLowerCase()))),
    );
    const failed: string[] = [];
    const all = (
      await Promise.all(
        feeds.map((f) =>
          this.fetchFeed(f).catch((e) => {
            failed.push(String(e instanceof Error ? e.message : e).slice(0, 80));
            return [] as Headline[];
          }),
        ),
      )
    ).flat();
    const since = Date.now() - o.sinceHours * 3600_000;
    const words = (o.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const seen = new Set<string>();
    const items = all
      .filter((h) => h.published === 0 || h.published >= since)
      .filter((h) => !words.length || words.every((w) => `${h.title} ${h.summary}`.toLowerCase().includes(w)))
      .sort((a, b) => b.published - a.published)
      .filter((h) => {
        const k = h.link.split("?")[0]!;
        const t = h.title.toLowerCase();
        if (seen.has(k) || seen.has(t)) return false;
        seen.add(k);
        seen.add(t);
        return true;
      })
      .slice(0, o.max);
    return { items, failed };
  }

  get hasGuardian(): boolean {
    return !!this.guardianKey?.();
  }

  /** Guardian Open Platform: search with the full article text. */
  async guardian(q: string, fromDate?: string, max = 5): Promise<{ title: string; url: string; published: string; byline?: string; text: string }[]> {
    const key = this.guardianKey?.();
    if (!key) throw new Error("the Guardian API key isn't set up (secrets/guardian-key)");
    const u = new URL("https://content.guardianapis.com/search");
    u.searchParams.set("q", q);
    u.searchParams.set("show-fields", "bodyText,byline");
    u.searchParams.set("order-by", "newest");
    u.searchParams.set("page-size", String(max));
    if (fromDate) u.searchParams.set("from-date", fromDate);
    u.searchParams.set("api-key", key);
    const res = await fetch(u, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Guardian API: HTTP ${res.status}`);
    const body = (await res.json()) as { response: { results: { webTitle: string; webUrl: string; webPublicationDate: string; fields?: { bodyText?: string; byline?: string } }[] } };
    return body.response.results.map((r) => ({ title: r.webTitle, url: r.webUrl, published: r.webPublicationDate, byline: r.fields?.byline, text: (r.fields?.bodyText ?? "").slice(0, 12_000) }));
  }
}
