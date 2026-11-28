import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { escapeHtml, type Pages } from "./pages.js";
import { partsIn } from "./time.js";
import * as ui from "./ui/index.js";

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
 * so a brief can't even load from this host; data: images only.
 */
export const BRIEF_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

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
 * The brief as stored, with a small fixed link back to the archive. It goes right after <body>
 * (or the head, or at the start) so it sits on top; its styles are inline, so the brief's own
 * CSS can't easily hide it. The archive link carries its own key, never the brief's.
 */
export function briefPage(html: string, archive: string): string {
  const back = ui.overlayLink(archive, "← all briefs");
  const body = /<body\b[^>]*>/i.exec(html);
  if (body) return html.slice(0, body.index + body[0].length) + back + html.slice(body.index + body[0].length);
  const head = /<\/head\s*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + back + html.slice(head.index + head[0].length);
  return back + html;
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
  const sp = new URLSearchParams({ k });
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
  label: string; // "fri 11/27"
  month: string; // "november 2026"
  briefs: (BriefRow & { time: string })[]; // oldest first within the day
}

/** Briefs (newest first) into one entry per local day, newest day first. */
export function groupByDay(rows: BriefRow[], tz: string): ArchiveDay[] {
  const days: ArchiveDay[] = [];
  for (const r of rows) {
    const p = partsIn(r.created_at, tz);
    const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
    let d = days.at(-1);
    if (d?.date !== date) {
      d = { date, label: `${DAYS[p.weekday]!.slice(0, 3).toLowerCase()} ${p.month}/${p.day}`, month: `${MONTHS[p.month - 1]!.toLowerCase()} ${p.year}`, briefs: [] };
      days.push(d);
    }
    d.briefs.push({ ...r, time: `${pad(p.hour)}:${pad(p.minute)}` });
  }
  for (const d of days) d.briefs.sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  return days;
}

// What only the archive needs, on top of src/ui: a day is one row, its date in mono on the left
// and its briefs beside it; on "all", morning and evening sit in two fixed columns. Colors are the
// design tokens only. A title is cut to one line like any row title (the full title is the link's
// tooltip), and each brief is a 44px tap target. On a phone the two columns stack beside the
// date, so a day is still one row, and the column names go, as table headers do.
const CSS = `
.cols,.day{display:grid;grid-template-columns:72px minmax(0,1fr);gap:0 12px;align-items:baseline}
.cols{padding:8px 0 6px;border-bottom:1px solid var(--rule);font:500 11px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}
.cols>div,.briefs.two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px}
.day .date{font:12px var(--mono);color:var(--mute);white-space:nowrap}
.briefs,.col,.others{min-width:0}.others{grid-column:1/-1}
.b{display:flex;align-items:center;gap:8px;min-height:44px;color:inherit;text-decoration:none}a.b:hover .t,a.b:active .t{text-decoration:underline}
.b .t{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.b .time{flex:none;font:12px var(--mono);color:var(--mute)}
.none{display:flex;align-items:center;min-height:44px;font:12px var(--mono);color:var(--rule)}
@media(max-width:${ui.PHONE_MAX - 0.02}px){.cols{display:none}.briefs.two{grid-template-columns:minmax(0,1fr)}}`;

/** One brief's link: the full title on hover, the time only when asked (two of a kind that day). */
function briefItem(pages: Signer, b: ArchiveDay["briefs"][number], o: { time: boolean; tag?: string }): string {
  const tag = o.tag ? ui.pill(o.tag, "idle") : "";
  const time = o.time ? `<span class="time">${b.time}</span>` : "";
  return `<a class="b" href="${escapeHtml(briefLink(pages, b.id))}" title="${escapeHtml(b.title)}">${tag}${time}<span class="t">${escapeHtml(stripDatePrefix(b.title))}</span></a>`;
}

/** A day's briefs of one kind; times show only when there's more than one. */
function kindItems(pages: Signer, d: ArchiveDay, kind: BriefKind, tag?: string): string {
  const of = d.briefs.filter((b) => b.kind === kind);
  return of.map((b) => briefItem(pages, b, { time: of.length > 1, tag })).join("");
}

function dayRow(pages: Signer, d: ArchiveDay, kind: BriefKind | undefined): string {
  const date = `<time class="date" datetime="${d.date}">${d.label}</time>`;
  if (kind) return `<li class="day">${date}<div class="briefs">${kindItems(pages, d, kind)}</div></li>`;
  // On "all", morning and evening keep fixed columns, with a faint dash so a missed run shows.
  // The owner asked for that dash: it's the one placeholder the design system's rules allow.
  const col = (k: BriefKind) => `<div class="col">${kindItems(pages, d, k) || '<span class="none">—</span>'}</div>`;
  const others = kindItems(pages, d, "other", "other");
  return `<li class="day">${date}<div class="briefs two">${col("morning")}${col("evening")}${others ? `<div class="others">${others}</div>` : ""}</div></li>`;
}

/**
 * The archive, on the design system (src/ui): one row per local day, newest first, under a
 * numbered section per month, ARCHIVE_PAGE_DAYS days to a page, with a kind filter and
 * newer/older paging as plain links (no script, no form). Titles are escaped. It reads every
 * brief's id, kind, title and time (never the HTML) so it can page by day; that's a few hundred
 * small rows a year.
 */
export function archivePage(db: DB, pages: Signer, tz: string, sp: URLSearchParams = new URLSearchParams()): string {
  const k = sp.get("k") ?? "";
  const v = parseArchiveView(sp);
  const rows = listBriefs(db, { kind: v.kind, max: 1_000_000 });
  const days = groupByDay(rows, tz);
  const pageCount = Math.max(1, Math.ceil(days.length / ARCHIVE_PAGE_DAYS));
  const page = Math.min(v.page, pageCount);
  const shown = days.slice((page - 1) * ARCHIVE_PAGE_DAYS, page * ARCHIVE_PAGE_DAYS);

  const months: string[] = [];
  for (let i = 0; i < shown.length; ) {
    const month = shown[i]!.month;
    const items: string[] = [];
    for (; i < shown.length && shown[i]!.month === month; i++) items.push(dayRow(pages, shown[i]!, v.kind));
    months.push(ui.sectionHead(months.length + 1, month) + `<ul class="rows">${items.join("")}</ul>`);
  }

  const filter = (kind: BriefKind | undefined, label: string) =>
    `<a class="chip" href="${escapeHtml(viewHref(k, { kind, page: 1 }))}"${v.kind === kind ? ' aria-current="page"' : ""}>${label}</a>`;
  const filters = `<nav class="chips" aria-label="Kind">${filter(undefined, "all")}${BRIEF_KINDS.map((x) => filter(x, x)).join("")}</nav>`;
  // Column names once, above the list, instead of a kind label on every row.
  const cols = !v.kind && months.length ? `<div class="cols" aria-hidden="true"><span>date</span><div><span>morning</span><span>evening</span></div></div>` : "";
  const newer = page > 1 ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page - 1 }))}" rel="prev">← newer</a>` : "<span></span>";
  const older = page < pageCount ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page + 1 }))}" rel="next">older →</a>` : "<span></span>";
  const pager = pageCount > 1 ? `<nav class="pager">${newer}<span>page ${page} of ${pageCount}</span>${older}</nav>` : "";

  return ui.page({
    title: "Briefs",
    kicker: "briefs",
    lede: `<span id="count">${rows.length} ${rows.length === 1 ? "brief" : "briefs"}</span>`,
    css: CSS,
    body: filters + cols + (months.length ? months.join("\n") : ui.empty(v.kind ? `No ${v.kind} briefs yet.` : "No briefs yet.")),
    footer: pager,
  });
}

/** Route for /briefs and /briefs/<id> on the tailnet pages server. Only links Mormo signed open them. */
export function briefsRoute(db: DB, pages: Signer & Pick<Pages, "checkSigned">, tz: string) {
  return async (_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    const h = { ...headers, "Content-Security-Policy": BRIEF_CSP, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" };
    const k = url.searchParams.get("k");
    const one = /^\/briefs\/(\d{1,15})\/?$/.exec(url.pathname);
    const brief = one && pages.checkSigned(`/briefs/${Number(one[1])}`, k) ? getBrief(db, Number(one[1])) : undefined;
    if (brief) res.writeHead(200, h).end(briefPage(brief.html, archiveLink(pages)));
    else if (/^\/briefs\/?$/.test(url.pathname) && pages.checkSigned("/briefs", k)) res.writeHead(200, h).end(archivePage(db, pages, tz, url.searchParams));
    else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
