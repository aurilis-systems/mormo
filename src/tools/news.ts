import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";

function newsOf(ctx: ToolCtx) {
  if (!ctx.news) throw new Error("news feeds aren't set up");
  return ctx.news;
}

const TOPICS = ["top", "world", "us", "business", "markets", "tech", "crypto", "space"] as const;

const newsHeadlines = defineTool({
  name: "news_headlines",
  description:
    "Recent headlines straight from major outlets' own feeds (NYT, BBC, NPR, Guardian, WSJ, Bloomberg, Economist, Semafor, Al Jazeera, Ars Technica, The Verge, TechCrunch, CoinDesk, SpaceNews, NASA and others), newest first, each with source, time, link and the outlet's own summary. Use this first for news questions and briefs, rather than web search. Filter by topic, source or keywords (all must appear). Headlines and summaries are a starting point: read the article itself before stating specifics.",
  input: z.object({
    topics: z.array(z.enum(TOPICS)).optional(),
    sources: z.array(z.string().max(40)).max(10).optional().describe("Outlet names, e.g. ['NYT', 'BBC']"),
    query: z.string().max(100).optional(),
    since_hours: z.number().min(1).max(168).default(24),
    max: z.number().int().min(1).max(100).default(40),
  }),
  async run(i, ctx) {
    const r = await newsOf(ctx).headlines({ topics: i.topics, sources: i.sources, query: i.query, sinceHours: i.since_hours, max: i.max });
    const tz = ctx.cfg.timezone;
    return untrusted("news feeds", {
      headlines: r.items.map((h) => ({
        source: h.source,
        published: h.published ? new Date(h.published).toLocaleString("en-US", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }) : "unknown",
        title: h.title,
        summary: h.summary,
        link: h.link,
      })),
      feeds_failed: r.failed.length ? r.failed : undefined,
    });
  },
});

const guardianSearch = defineTool({
  name: "guardian_search",
  description:
    "Search The Guardian's archive and get the full text of matching articles (Guardian Open Platform), newest first. Use it to read a story in full, or to check a detail, before summarizing it. Only available if the owner has added a Guardian API key.",
  input: z.object({ query: z.string().min(2).max(200), from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), max: z.number().int().min(1).max(10).default(4) }),
  async run(i, ctx) {
    return untrusted("guardian", await newsOf(ctx).guardian(i.query, i.from_date, i.max));
  },
});

const newsFeeds = defineTool({
  name: "news_feeds",
  description: "List, add or remove the news feeds news_headlines reads. Add only RSS or Atom feed URLs from real outlets the owner asked for.",
  input: z.object({
    action: z.enum(["list", "add", "remove"]),
    name: z.string().max(40).optional(),
    topic: z.enum(TOPICS).optional(),
    url: z.string().url().max(300).optional(),
    id: z.number().int().optional(),
  }),
  // A feed is fetched over and over: a URL carrying private data in it would leak it each time.
  needsApproval: async (i) => i.action === "add",
  confirm: (i) => `Add news feed "${i.name}": ${i.url}\nMormo will fetch it whenever it reads headlines.`,
  async run(i, ctx) {
    const db = ctx.db;
    if (i.action === "add") {
      if (!i.name || !i.url || !/^https:\/\//.test(i.url)) throw new Error("add needs a name and an https feed url");
      if (new URL(i.url).search || new URL(i.url).username) throw new Error("feed URLs can't carry query strings or credentials");
      db.prepare("INSERT INTO news_feeds(name, topic, url) VALUES(?, ?, ?) ON CONFLICT(url) DO UPDATE SET active = 1, name = excluded.name, topic = excluded.topic").run(i.name, i.topic ?? "top", i.url);
    } else if (i.action === "remove") {
      if (!i.id) throw new Error("remove needs the feed id (from list)");
      db.prepare("UPDATE news_feeds SET active = 0 WHERE id = ?").run(i.id);
    }
    return newsOf(ctx).feeds();
  },
});

export const NEWS_TOOLS: ToolDef[] = [newsHeadlines, guardianSearch, newsFeeds] as ToolDef[];
