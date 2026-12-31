import { z } from "zod";
import { figuresOf, filingsOf, findCompanies, searchText } from "../integrations/sec.js";
import { defineTool, untrusted, type ToolDef } from "./types.js";

const filings = defineTool({
  name: "company_filings",
  description:
    "What a company told the SEC, straight from the SEC: its latest filings (10-K yearly, 10-Q quarterly, 8-K for events, S-1 to go public, DEF 14A for pay and votes) and the figures it reported (revenue, income, earnings per share, cash, assets), each with the year before. Use it before searching for a company's results, finances or official announcements. Private companies only have Form D, a notice of raising money. With words, it searches the text of filings, one company's or everyone's. Figures are in the unit given, exactly as filed: say which period and filing they're from and link it. A fund named after a company is not that company. For share prices use price_chart or market_prices.",
  input: z.object({
    company: z.string().trim().min(1).max(100).optional().describe("Ticker or name"),
    words: z.string().trim().min(2).max(200).optional().describe('Words to find in filings; "in quotes" for an exact phrase'),
    forms: z.array(z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{1,12}$/)).max(8).default([]).describe("Only these forms, like 10-K or 8-K; 4 is insiders' trades"),
    since: z.string().regex(/^\d{4}-\d\d-\d\d$/).optional().describe("With words: filed on or after this date"),
    limit: z.number().int().min(1).max(30).default(10),
  }),
  async run(i, ctx) {
    if (!i.company && !i.words) throw new Error("give a company, words to look for, or both");
    const found = i.company ? await findCompanies(i.company) : undefined;
    const c = found?.best;
    if (found && !c) return untrusted("sec", { note: found.others.length ? "No company by exactly that name or ticker files with the SEC. These are only similar; ask for one by its full name if it's meant." : "Nothing by that name files with the SEC.", similar: found.others });
    const others = found?.others.length ? { similar: found.others.map((o) => o.name) } : {};
    if (i.words) return untrusted("sec", { ...(c ? { company: c } : {}), ...(await searchText({ words: i.words, cik: c?.cik, forms: i.forms, since: i.since, until: new Date(ctx.now()).toISOString().slice(0, 10), limit: i.limit })) });
    const [list, figures] = await Promise.all([filingsOf(c!, i.forms, i.limit, ctx.now()), i.forms.length ? undefined : figuresOf(c!)]);
    return untrusted("sec", { ...list, ...(figures?.length ? { figures } : {}), ...others });
  },
});

export const SEC_TOOLS: ToolDef[] = [filings] as ToolDef[];
