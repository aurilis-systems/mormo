import { z } from "zod";
import { defineTool, fullTextLink, type ToolCtx, type ToolDef } from "./types.js";
import { siteSummary } from "../agent/approval.js";
import { SITE_NAME, SITE_PATH, type SiteFile } from "../sites.js";
import { formatTime } from "../time.js";

function sitesOf(ctx: ToolCtx) {
  if (!ctx.sites) throw new Error("sites aren't set up on this host");
  return ctx.sites;
}

const Name = z.string().regex(SITE_NAME).describe("Short lowercase name, letters/digits/dashes; it's the URL path, e.g. pink-bat → …/pink-bat/");

const sitePublish = defineTool({
  // Owner turns only (tasks and mail-driven events can't publish), and like share_publish it needs
  // the owner's OK when private data is in the conversation: a preview runs scripts in the owner's
  // browser, and a page can still navigate away carrying what it holds (CSP can't stop that).
  ownerOnly: true,
  autoApproveWhenNoPrivateData: true,
  name: "site_publish",
  description:
    "Put a static, interactive site (a browser game, toy, demo, visualisation: HTML/CSS/JS plus images, audio, fonts) on Mormo's tailnet-only preview host, preview-mormo.pasiphae.io/<name>/, for the owner to try. Publishing the same name again replaces it (same link). Nothing runs server-side: everything must work in the browser from the site's own files. The page's CSP allows scripts, styles, images, media, fonts and fetch() only from its own host (inline <script>/<style> are fine), so bundle every asset; no CDNs, external fonts, analytics or iframes. Give either html (a single-file site, saved as index.html) or files (each with a path and either text you write or the file_id of a file code execution made, e.g. generated sprites or sounds), or both. Paths are plain names at most one folder deep (index.html, game.js, sprites/bat.png). Sites share one origin, so namespace localStorage keys by site name. To put it on the public internet afterwards, use site_go_public.",
  input: z.object({
    name: Name,
    html: z.string().max(5_000_000).optional().describe("A single-file site: the full index.html"),
    files: z
      .array(
        z.object({
          path: z.string().regex(SITE_PATH),
          text: z.string().max(5_000_000).optional(),
          file_id: z.string().regex(/^file_[A-Za-z0-9]+$/).optional(),
        }),
      )
      .max(300)
      .optional(),
  }),
  confirm: (i, ctx) => {
    // A summary, not the HTML: a site can be thousands of lines, too long for a chat message.
    // The full index page is behind a private link for checking.
    const body = i.html ?? (i.files ?? []).find((f) => f.path === "index.html")?.text ?? "";
    return (
      `PUT SITE ON YOUR PRIVATE PREVIEW: ${sitesOf(ctx).url("preview", i.name)}\n(tailnet only; private data was in this conversation, so check nothing private is in it)\n${siteSummary(i)}` +
      (body ? `\nFull index.html: ${fullTextLink(ctx, `site ${i.name}`, body)}` : "")
    );
  },
  async run(i, ctx) {
    const sites = sitesOf(ctx);
    const out: SiteFile[] = [];
    if (i.html !== undefined) out.push({ path: "index.html", data: Buffer.from(i.html) });
    const known = ctx.conversationFiles ?? [];
    for (const f of i.files ?? []) {
      if ((f.text === undefined) === (f.file_id === undefined)) throw new Error(`"${f.path}": give exactly one of text or file_id`);
      if (f.file_id !== undefined) {
        // Only files this conversation's code execution produced: no guessed or foreign ids.
        if (!known.includes(f.file_id)) throw new Error(`"${f.path}": ${f.file_id} isn't a file code execution made in this conversation`);
        out.push({ path: f.path, data: (await ctx.downloadFile(f.file_id)).data });
      } else out.push({ path: f.path, data: Buffer.from(f.text!) });
    }
    const r = sites.publishPreview(i.name, out);
    return { ...r, note: "Tailnet-only preview: the owner can open it on their devices. It's not public until site_go_public." };
  },
});

const siteGoPublic = defineTool({
  // Always asks: it puts runnable pages on the owner's domain, and web content Mormo read
  // (which doesn't count as private) could otherwise ask for it unseen.
  ownerOnly: true,
  name: "site_go_public",
  description:
    "Put a site on the public internet at public-mormo.pasiphae.io/<name>/, copying exactly what's on its preview (replacing any public version, same link). Anyone with the link can open it. Use only when the owner asks to make a site public or share it with someone, after they've seen the preview. Never put private details in a public site. The owner always approves this first; Mormo requests it automatically.",
  input: z.object({
    name: Name,
    /** Set when the approval is requested: the preview's content hash the owner approved. */
    __hash: z.string().optional(),
  }),
  confirm: (i, ctx) => {
    const sites = sitesOf(ctx);
    const d = sites.describe("preview", i.name);
    // Pin the approved version: if the preview changes before the owner says yes, nothing goes public.
    i.__hash = d.hash;
    const list = d.files.slice(0, 15).map((f) => `- ${f.path} (${(f.bytes / 1024).toFixed(0)} KB)`);
    if (d.files.length > 15) list.push(`- … ${d.files.length - 15} more`);
    return `MAKE SITE PUBLIC: ${sites.url("public", i.name)}\n(anyone with the link; exactly the version on ${sites.url("preview", i.name)} now, ${d.hash})\n${list.join("\n")}\nTry the preview before approving.`;
  },
  async run(i, ctx) {
    return sitesOf(ctx).promote(i.name, i.__hash);
  },
});

const siteList = defineTool({
  name: "site_list",
  description: "List Mormo's sites, with their preview and public links, and whether the public version matches the preview.",
  input: z.object({}),
  async run(_i, ctx) {
    return sitesOf(ctx).list().map(({ updated, ...s }) => ({ ...s, updated: formatTime(updated, ctx.cfg.timezone) }));
  },
});

const siteDelete = defineTool({
  name: "site_delete",
  description: "Take a site down, from the preview host, the public host, or both, when the owner asks. Anyone who already loaded it may have kept a copy.",
  input: z.object({ name: Name, where: z.enum(["preview", "public", "both"]) }),
  async run(i, ctx) {
    const sites = sitesOf(ctx);
    const out: Record<string, boolean> = {};
    for (const w of i.where === "both" ? (["preview", "public"] as const) : [i.where]) out[w] = sites.delete(w, i.name);
    return { deleted: out };
  },
});

export const SITE_TOOLS = [sitePublish, siteGoPublic, siteList, siteDelete] as ToolDef[];
