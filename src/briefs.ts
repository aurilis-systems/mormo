import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, type DB } from "./db.js";
import { escapeHtml, type Pages } from "./pages.js";
import { formatTime, partsIn } from "./time.js";
import * as ui from "./ui/index.js";
import { APP_LINKS, type AppFrame } from "./app-nav.js";
import { briefThemeCss, DEFAULT_BRIEF_THEME, isBriefTheme, type BriefTheme } from "./ui/brief-themes.js";
import { repairBrief } from "./brief-markup.js";
import { withPdfExport } from "./pdf-export.js";
import { FONT_PATH, fontFaceCss, fontFile } from "./brief-font.js";

// Morning and evening briefs as private pages: each one a full HTML document Mormo wrote, kept
// for good in SQLite and served on the tailnet pages server at a signed link (/briefs/<id>),
// with a signed archive at /briefs. The HTML is model-written, often from mail and other
// third-party text, so it's served with a CSP that blocks scripts and every external load
// (inline styles and data: images only), and the few tags that act without a load or a click
// (meta refresh, link prefetch) are stripped before it's stored.

export const BRIEF_SCHEMA = `
CREATE TABLE IF NOT EXISTS briefs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('morning','evening','other')),
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  html TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS briefs_created ON briefs(created_at);
`;

export type BriefKind = "morning" | "evening" | "other";
export const BRIEF_KINDS: readonly BriefKind[] = ["morning", "evening", "other"];

/**
 * Served on brief and archive pages instead of the pages server's default: no img-src 'self',
 * so a brief can't even load from this host; data: images only. font-src 'self' is for the
 * theme's Berkeley Mono at /briefs/font/ (src/brief-font.ts): a font file can't carry anything
 * out, and nothing a brief writes survives briefBody() to point a @font-face anywhere.
 */
export const BRIEF_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// The owner's pick from the gallery at /briefs/designs (src/brief-designs.ts). Read on every
// page load, so switching restyles every brief at once, old ones too: the stored HTML is the same.
const THEME_KEY = "brief_theme";

/** The brief theme in use: the owner's pick, or the plain look until they choose one. */
export function briefTheme(db: DB): BriefTheme {
  const t = kvGet(db, THEME_KEY);
  return isBriefTheme(t) ? t : DEFAULT_BRIEF_THEME;
}

export function setBriefTheme(db: DB, theme: BriefTheme): void {
  kvSet(db, THEME_KEY, theme);
}

export interface BriefRow {
  id: number;
  kind: BriefKind;
  title: string;
  created_at: number;
}

/**
 * Remove <link> tags and any <meta> with http-equiv: a meta refresh navigates (carrying whatever
 * is in its URL) the moment the page opens, and link prefetch/dns-prefetch can reach out before
 * CSP has a say. Neither is needed with inline CSS. Plain metas (charset, viewport) stay, so the
 * page still fits the phone. Attribute names aren't entity-decoded, so http-equiv can't hide.
 * Repeated until nothing changes, so removing one tag can't join the pieces around it into another.
 */
export function stripActiveTags(html: string): string {
  let out = html;
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/<(meta|link)\b[^>]*>?/gi, (tag, name: string) => (name.toLowerCase() === "link" || /http-equiv/i.test(tag) ? "" : tag));
  }
  return out;
}

export function saveBrief(db: DB, b: { kind: BriefKind; title: string; html: string }, at: number): number {
  const title = b.title.replace(/\s+/g, " ").trim().slice(0, 200) || "Brief";
  const r = db.prepare("INSERT INTO briefs(kind, title, created_at, html) VALUES(?, ?, ?, ?)").run(b.kind, title, at, stripActiveTags(b.html));
  return Number(r.lastInsertRowid);
}

export function getBrief(db: DB, id: number): (BriefRow & { html: string }) | undefined {
  return db.prepare("SELECT id, kind, title, created_at, html FROM briefs WHERE id = ?").get(id) as (BriefRow & { html: string }) | undefined;
}

export interface BriefQuery {
  since?: number;
  kind?: BriefKind;
  max?: number;
  offset?: number;
}

function whereFor(q: BriefQuery): { sql: string; args: (string | number)[] } {
  const parts: string[] = [];
  const args: (string | number)[] = [];
  if (q.since !== undefined) (parts.push("created_at >= ?"), args.push(q.since));
  if (q.kind) (parts.push("kind = ?"), args.push(q.kind));
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", args };
}

/** Newest first. */
export function listBriefs(db: DB, q: BriefQuery = {}): BriefRow[] {
  const { sql, args } = whereFor(q);
  return db
    .prepare(`SELECT id, kind, title, created_at FROM briefs ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, q.max ?? 50, q.offset ?? 0) as unknown as BriefRow[];
}

export function countBriefs(db: DB, q: BriefQuery = {}): number {
  const { sql, args } = whereFor(q);
  return (db.prepare(`SELECT COUNT(*) AS n FROM briefs ${sql}`).get(...args) as { n: number }).n;
}

type Signer = Pick<Pages, "signedLink">;

export const briefLink = (pages: Signer, id: number) => pages.signedLink(`/briefs/${id}`);
export const archiveLink = (pages: Signer) => pages.signedLink("/briefs");

const pad = (n: number) => String(n).padStart(2, "0");
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The local date and time of a brief, in the owner's timezone. */
export function briefWhen(at: number, tz: string): { date: string; day: string; time: string } {
  const p = partsIn(at, tz);
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, day: `${DAYS[p.weekday]}, ${MONTHS[p.month - 1]} ${p.day}, ${p.year}`, time: `${pad(p.hour)}:${pad(p.minute)}` };
}

/**
 * A brief's own HTML as a fragment for the shared page shell: only what's inside <body> (the
 * document after </head> when there's no body tag), with every <style> block, <script>, <head>
 * and document tag removed, and the style and presentational color/font attributes taken off
 * each tag. So every brief, old ones too, reads in the one look of docs/style-guide.md whatever
 * the model wrote, and nothing it wrote can hide or restyle the link back to the archive. Each
 * removal repeats until nothing changes, like stripActiveTags. The stored HTML is untouched.
 */
export function briefBody(html: string): string {
  const body = /<body\b[^>]*>/i.exec(html);
  const head = /<\/head\s*>/i.exec(html);
  let out = body ? html.slice(body.index + body[0].length) : head ? html.slice(head.index + head[0].length) : html;
  const end = /<\/body\s*>/i.exec(out);
  if (end) out = out.slice(0, end.index);
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = stripActiveTags(out)
      // An unclosed one runs to the end, as a browser would read it.
      .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
      .replace(/<\/?(?:!doctype|html|body|head|meta)\b[^>]*>?/gi, "")
      .replace(/<[a-z][^>]*>/gi, (tag) => tag.replace(/\s(?:style|bgcolor|background|color|face)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ""));
  }
  return out.trim();
}

/**
 * A brief in the shared page shell (src/ui): the link back to the archive first, with when it
 * was saved (formatTime) beside it, then the brief. The archive link carries its own key, never
 * the brief's. When the brief has its own <h1>, the shell adds none, so the title shows once.
 * The body is repaired (repairBrief) so it reads right without the model's CSS, and styled by the
 * theme (src/ui/brief-themes.ts). top replaces the first line (the design gallery's).
 */
export function briefPage(title: string, html: string, archive: string, when?: string, theme: BriefTheme = DEFAULT_BRIEF_THEME, top?: string): string {
  const body = repairBrief(briefBody(html));
  const back = top ?? `<p class="meta"><a href="${escapeHtml(archive)}">← all briefs</a>${when ? ` · ${escapeHtml(when)}` : ""}</p>`;
  return ui.page({ title, top: back, h1: /<h1\b/i.test(body) ? "" : undefined, body: `<article class="brief">${body}</article>`, css: briefThemeCss(theme, fontFaceCss()) });
}

// Paged by local day, not by brief, so a day's briefs never split across pages (that would show a
// false "—" for the half on the other page).
export const ARCHIVE_PAGE_DAYS = 31;

/** What the archive shows, from its query string: checked and capped. */
export interface ArchiveView {
  kind?: BriefKind;
  page: number;
}

export function parseArchiveView(sp: URLSearchParams): ArchiveView {
  const kind = sp.get("kind");
  return {
    kind: (BRIEF_KINDS as readonly string[]).includes(kind ?? "") ? (kind as BriefKind) : undefined,
    page: Math.max(1, Math.min(1e6, Number.parseInt(sp.get("page") ?? "1", 10) || 1)),
  };
}

/** The archive's URL for a view, relative to itself, keeping the key so the link still opens. */
function viewHref(k: string, v: ArchiveView): string {
  const sp = new URLSearchParams(k ? { k } : {});
  if (v.kind) sp.set("kind", v.kind);
  if (v.page > 1) sp.set("page", String(v.page));
  return `?${sp}`;
}

// A date the model put at the start of a title ("Friday, Nov 27: ", "Thursday, Nov 26 evening: ",
// "Sat Nov 28 — ", "11/27 - ", "2026-11-27: "). The archive row already shows the date, so it's
// dropped there; a bare weekday ("Friday evening") isn't a date and stays.
const WEEKDAY = String.raw`(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?`;
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?`;
const DATE = String.raw`(?:${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}\s+${MONTH}(?:,?\s+\d{4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{4}-\d\d-\d\d)`;
const DATE_PREFIX = new RegExp(
  String.raw`^\s*(?:${WEEKDAY},?\s+)?${DATE}(?:,?\s+(?:morning|afternoon|evening|night))?(?:\s+brief)?\s*(?:[:|·—–]|-(?=\s))\s*(?=\S)`,
  "i",
);

/** A title for display without a leading date; the stored title is untouched. Never returns empty. */
export function stripDatePrefix(title: string): string {
  const rest = title.replace(DATE_PREFIX, "");
  return rest.trim() ? rest : title;
}

export interface ArchiveDay {
  date: string; // 2026-11-27, local
  label: string; // "2026-11-27 fri"
  month: string; // "november 2026"
  briefs: (BriefRow & { time: string })[]; // oldest first within the day; time from formatTime
}

/** A day's date as the archive shows it, in the owner's timezone: "2026-11-28 sat", date first, weekday after. */
export function dayLabel(at: number, tz: string): string {
  const p = partsIn(at, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${DAYS[p.weekday]!.slice(0, 3).toLowerCase()}`;
}

/** Briefs (newest first) into one entry per local day, newest day first. */
export function groupByDay(rows: BriefRow[], tz: string): ArchiveDay[] {
  const days: ArchiveDay[] = [];
  for (const r of rows) {
    const p = partsIn(r.created_at, tz);
    const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
    let d = days.at(-1);
    if (d?.date !== date) {
      d = { date, label: dayLabel(r.created_at, tz), month: `${MONTHS[p.month - 1]!.toLowerCase()} ${p.year}`, briefs: [] };
      days.push(d);
    }
    d.briefs.push({ ...r, time: formatTime(r.created_at, tz) });
  }
  for (const d of days) d.briefs.sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  return days;
}

/** One brief's link, its title in full (wrapping); the time first only when asked (two of a kind that day). */
function briefItem(pages: Signer, b: ArchiveDay["briefs"][number], o: { time: boolean }): string {
  return `${o.time ? `<code>${b.time}</code> ` : ""}<a href="${escapeHtml(briefLink(pages, b.id))}">${escapeHtml(stripDatePrefix(b.title))}</a>`;
}

/** A day's briefs of one kind, one per line; times show only when there's more than one. */
function kindItems(pages: Signer, d: ArchiveDay, kind: BriefKind): string {
  const of = d.briefs.filter((b) => b.kind === kind);
  return of.map((b) => briefItem(pages, b, { time: of.length > 1 })).join("<br>");
}

/** A month's days as table rows: the date, then a column per kind shown. */
function dayCells(pages: Signer, d: ArchiveDay, kinds: BriefKind[]): string[] {
  // Kept on one line so the date and its weekday never split; the column widens to fit it.
  const date = `<time datetime="${d.date}" style="white-space:nowrap">${d.label}</time>`;
  // On "all", a muted dash holds an empty morning or evening cell so a missed run shows. The
  // owner asked for that dash: it's the one placeholder the design system's rules allow.
  return [date, ...kinds.map((k) => kindItems(pages, d, k) || (k === "other" ? "" : '<span class="meta">—</span>'))];
}

/**
 * The archive, on the design system (src/ui): a table per month, one row per local day, newest
 * first, ARCHIVE_PAGE_DAYS days to a page, with a kind filter and newer/older paging as plain
 * links (no script, no form). On "all", morning and evening are columns, and "other" is one too
 * when a month has any. Titles are escaped. It reads every brief's id, kind, title and time
 * (never the HTML) so it can page by day; that's a few hundred small rows a year.
 */
export function archivePage(db: DB, pages: Signer, tz: string, sp: URLSearchParams = new URLSearchParams(), nav?: ui.PageOpts["nav"]): string {
  const k = nav ? "" : (sp.get("k") ?? "");
  const v = parseArchiveView(sp);
  const rows = listBriefs(db, { kind: v.kind, max: 1_000_000 });
  const days = groupByDay(rows, tz);
  const pageCount = Math.max(1, Math.ceil(days.length / ARCHIVE_PAGE_DAYS));
  const page = Math.min(v.page, pageCount);
  const shown = days.slice((page - 1) * ARCHIVE_PAGE_DAYS, page * ARCHIVE_PAGE_DAYS);

  const months: string[] = [];
  for (let i = 0; i < shown.length; ) {
    const month = shown[i]!.month;
    const days: ArchiveDay[] = [];
    for (; i < shown.length && shown[i]!.month === month; i++) days.push(shown[i]!);
    const kinds: BriefKind[] = v.kind ? [v.kind] : days.some((d) => d.briefs.some((b) => b.kind === "other")) ? ["morning", "evening", "other"] : ["morning", "evening"];
    months.push(ui.heading(month) + ui.table(["date", ...kinds], days.map((d) => dayCells(pages, d, kinds))));
  }

  const filters = `<p>kind: ${ui.links([undefined, ...BRIEF_KINDS].map((kind) => ({ label: kind ?? "all", href: viewHref(k, { kind, page: 1 }), current: v.kind === kind })))}</p>`;
  const pager =
    pageCount > 1
      ? ui.footer([
          page > 1 ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page - 1 }))}" rel="prev">← newer</a>` : "",
          `page ${page} of ${pageCount}`,
          page < pageCount ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page + 1 }))}" rel="next">older →</a>` : "",
        ])
      : "";

  return ui.page({
    title: "Briefs",
    kicker: "briefs",
    // The owner's app's, or a portal user's own (src/portal.ts).
    nav,
    lede: `<span id="count">${rows.length} ${rows.length === 1 ? "brief" : "briefs"}</span>`,
    // In the chosen brief theme too, so the archive and its briefs look like one place.
    body: `<div class="brief">${filters + (months.length ? months.join("\n") : ui.empty(v.kind ? `No ${v.kind} briefs yet.` : "No briefs yet."))}</div>`,
    footer: pager,
    css: briefThemeCss(briefTheme(db), fontFaceCss()),
  });
}

type Route = (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>) => Promise<boolean>;

/**
 * Route for /briefs and /briefs/<id> on the tailnet pages server. Links Mormo signed open
 * them, and so does the owner's app session. Two things under /briefs open without a key: the theme's font files (a typeface, served
 * only from the installed list, never by a path from the request), and the design gallery at
 * /briefs/designs, handed to designs, which is behind the app's login (src/brief-designs.ts).
 */
export function briefsRoute(db: DB, pages: Signer & Pick<Pages, "checkSigned">, tz: string, designs?: Route, app?: Pick<AppFrame, "session" | "nav">) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    if (designs && /^\/briefs\/designs(?:\/|$)/.test(url.pathname)) return designs(req, res, url, headers);
    if (url.pathname.startsWith(FONT_PATH)) {
      const f = fontFile(url.pathname.slice(FONT_PATH.length));
      if (!f) return void res.writeHead(404, headers).end("not found\n"), true;
      return void res.writeHead(200, { ...headers, "Content-Type": f.type, "Cache-Control": "private, max-age=604800" }).end(f.body), true;
    }
    const h = { ...headers, "Content-Security-Policy": BRIEF_CSP, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" };
    const k = url.searchParams.get("k");
    const one = /^\/briefs\/(\d{1,15})\/?$/.exec(url.pathname);
    // Opened by the session: plain links, and the archive gets the app's nav.
    const mine = !!app?.session(req);
    const links = mine ? APP_LINKS : pages;
    const brief = one && (mine || pages.checkSigned(`/briefs/${Number(one[1])}`, k)) ? getBrief(db, Number(one[1])) : undefined;
    if (brief) {
      const when = formatTime(brief.created_at, tz);
      const html = briefPage(brief.title, brief.html, archiveLink(links), when, briefTheme(db));
      const p = withPdfExport(html, BRIEF_CSP, { kind: "brief", title: stripDatePrefix(brief.title), date: briefWhen(brief.created_at, tz).date, line: when });
      res.writeHead(200, { ...h, "Content-Security-Policy": p.csp }).end(p.html);
    } else if (/^\/briefs\/?$/.test(url.pathname) && (mine || pages.checkSigned("/briefs", k))) res.writeHead(200, h).end(archivePage(db, links, tz, url.searchParams, mine ? app!.nav("library", "briefs") : undefined));
    else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
