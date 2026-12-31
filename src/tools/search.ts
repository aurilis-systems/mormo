import { z } from "zod";
import { withIntegration } from "./available.js";
import { defineTool, untrusted, type ToolDef } from "./types.js";

// search_web: Mormo's own web search (src/integrations/websearch.ts). Like Anthropic's web_search it
// doesn't ask first, whatever is in the conversation: the prompt keeps private details out of queries.

const searchWeb = defineTool({
  name: "search_web",
  description:
    "Search the web: Mormo's own search, with Google's results. Use this first for anything you need to look up. Gives titles, addresses, dates and snippets and, when Google has them, a direct answer, a place's address, phone and hours this week, nearby places, and news. Open a result with browse_page. If this fails, use web_search.",
  input: z.object({
    query: z.string().trim().min(2).max(300).describe("What you'd type into Google. Never the owner's private details"),
    within: z.enum(["day", "week", "month", "year"]).optional().describe("Only pages from the last day, week, month or year"),
  }),
  async run(i, ctx) {
    if (!ctx.webSearch) throw new Error("web search isn't set up here (secrets/serpapi-key)");
    // The query isn't repeated here: an address in it would then count as one a search returned (src/agent/seen.ts).
    return untrusted("search_web", await ctx.webSearch.search(i));
  },
});

export const SEARCH_TOOLS: ToolDef[] = withIntegration("web search", (c) => !!c.webSearch?.configured, [searchWeb] as ToolDef[]);
