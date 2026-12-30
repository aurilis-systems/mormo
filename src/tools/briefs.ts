import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";
import { archiveLink, BRIEF_KINDS, briefLink, briefTheme, briefWhen, countBriefs, listBriefs, saveBrief, setBriefTheme, type BriefKind } from "../briefs.js";
import { DESIGNS_PATH } from "../brief-designs.js";
import { BRIEF_THEMES, THEME_INFO } from "../ui/brief-themes.js";
import { formatTime } from "../time.js";

const Kind = z.enum(BRIEF_KINDS as [BriefKind, ...BriefKind[]]);

const briefPublish = defineTool({
  // No approval, and usable from standing tasks, like page_publish: the page is only on the
  // owner's tailnet behind a signed link, and its CSP blocks scripts and external loads.
  name: "brief_publish",
  description:
    "Publish a morning or evening brief (or another brief-style digest: kind other) as a private web page on the owner's tailnet, and get back its link to text with a one-line summary. Every brief is kept in an archive the page links to. html is the brief's content as plain semantic HTML: headings, paragraphs, lists, tables and links, following the publishing rules. The look is the owner's chosen brief theme: <style> blocks and style, color and font attributes are dropped, so don't write any; class attributes stay, and the theme styles these, which also read right with no CSS: an opening sentence as <p class=\"lede\">; stats as <dl class=\"figures\"><div><dt>next up</dt><dd>10:00 <small>tailscale review</small></dd></div>…</dl>; each section as <section><h2><span class=\"n\">01</span> Needs you</h2>…</section> (a space after the number); Needs you as <ul class=\"todo\"><li>Reply to Sam <small class=\"due\">today</small></li></ul>; the day's events as <ol class=\"timeline\"><li><time>10:00</time> tailscale review</li></ol>; a status word as <span class=\"st ok\">ok</span> (ok, warn or bad; always the word, never a mark). Scripts never run, and nothing external loads (data: images are fine). Links to other pages are fine. The title is the page's heading unless the html has its own <h1>; don't repeat it. A small '← all briefs' link is added at the top. Title: short, e.g. 'Friday, Nov 13: dentist 3pm, 2 replies owed'.",
  input: z.object({
    kind: Kind,
    title: z.string().min(1).max(200),
    html: z.string().min(1).max(2_000_000),
  }),
  async run(i, ctx) {
    const id = saveBrief(ctx.db, i, ctx.now());
    return { id, url: briefLink(ctx.pages, id), archive: archiveLink(ctx.pages) };
  },
});

const briefList = defineTool({
  // Titles are about the owner's day (meetings, mail), and can quote third-party text.
  readsPrivateData: true,
  name: "brief_list",
  description:
    "Past briefs Mormo published with brief_publish, newest first: id, kind (morning, evening, other), title, when it was made (owner's local time, with weekday) and its private link. Use for 'send me Tuesday's brief' or 'last week's evening briefs'. days back (default 14), kind to narrow, max rows. Read-only. Also returns the archive page link.",
  input: z.object({
    days: z.number().positive().max(3650).default(14),
    kind: Kind.optional(),
    max: z.number().int().min(1).max(200).default(30),
  }),
  async run(i, ctx) {
    const q = { since: ctx.now() - i.days * 86400_000, kind: i.kind };
    const rows = listBriefs(ctx.db, { ...q, max: i.max });
    return {
      archive: archiveLink(ctx.pages),
      count: rows.length,
      total: countBriefs(ctx.db, q),
      ...untrusted(
        "brief_list",
        rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, created_at: formatTime(r.created_at, ctx.cfg.timezone), date: briefWhen(r.created_at, ctx.cfg.timezone).date, url: briefLink(ctx.pages, r.id) })),
      ),
    };
  },
});

const briefThemeTool = defineTool({
  // No approval: it only changes how brief pages look, from a fixed list, and is undone the same
  // way. Owner-only, so a standing task or text in a mail can't switch it.
  ownerOnly: true,
  logAuto: (i) => i.theme !== undefined,
  name: "brief_theme",
  description:
    "The look of every brief page (each brief, the archive, the portal's copies): which theme is in use, the options, and the design gallery's link, where the owner can see each one with the latest brief and pick. With theme, switch to it, only when the owner asks. Options: " +
    BRIEF_THEMES.map((t) => `${t} (${THEME_INFO[t].summary})`).join("; "),
  input: z.object({ theme: z.enum(BRIEF_THEMES).optional() }),
  async run(i, ctx) {
    if (i.theme) setBriefTheme(ctx.db, i.theme);
    return { theme: briefTheme(ctx.db), options: BRIEF_THEMES, gallery: `${ctx.cfg.pages.base_url.replace(/\/$/, "")}${DESIGNS_PATH}` };
  },
});

export const BRIEF_TOOLS: ToolDef[] = [briefPublish, briefList, briefThemeTool] as ToolDef[];
