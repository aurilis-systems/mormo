import { z } from "zod";
import { withIntegration } from "./available.js";
import { defineTool, untrusted, type ToolDef } from "./types.js";

/** One answer's worth; the rest of a long article comes with from. */
const PART = 30_000;

const wikipedia = defineTool({
  name: "wikipedia",
  description:
    "Read Mormo's own copy of the English Wikipedia: instant, and it uses up no searches. Use it for background: what or who something is, history, science, how things work. Give an article's title to get its text, or words to look for to get matching articles, then ask for one by its title. The copy is refreshed monthly ('edited' is the version's date) and leaves out tables and infoboxes, so for anything recent or changeable, or a figure from a table, open 'article', the live page, with browse_page. When you use it, link the owner to 'article'.",
  input: z.object({
    query: z.string().trim().min(1).max(200).describe("An article's title, or what to look for"),
    from: z.number().int().min(0).default(0).describe("Where to go on from in a long article: the next_from of the part before"),
  }),
  async run(i, ctx) {
    if (!ctx.wikipedia?.ready) throw new Error("Mormo's copy of Wikipedia isn't here yet; use search_web");
    const a = ctx.wikipedia.read(i.query);
    if (a) {
      const { text, summary: _s, ...rest } = a;
      const end = i.from + PART;
      return untrusted("wikipedia", { ...rest, text: text.slice(i.from, end), ...(end < text.length ? { next_from: end, length: text.length } : {}) });
    }
    const articles = ctx.wikipedia.search(i.query);
    return untrusted("wikipedia", articles.length ? { articles } : { articles, note: "No article has all those words. Try fewer, or search_web." });
  },
});

export const WIKIPEDIA_TOOLS: ToolDef[] = withIntegration("wikipedia copy", (c) => !!c.wikipedia?.ready, [wikipedia] as ToolDef[]);
