import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { escapeHtml, type Pages } from "./pages.js";
import { partsIn } from "./time.js";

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
  const back = `<a href="${escapeHtml(archive)}" style="position:fixed;top:.5rem;left:.5rem;z-index:2147483647;padding:.2rem .6rem;border-radius:1rem;background:rgba(40,36,30,.85);color:#f7f3ec;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;text-decoration:none;letter-spacing:.02em">← all briefs</a>`;
  const body = /<body\b[^>]*>/i.exec(html);
  if (body) return html.slice(0, body.index + body[0].length) + back + html.slice(body.index + body[0].length);
  const head = /<\/head\s*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + back + html.slice(head.index + head[0].length);
  return back + html;
}

export const ARCHIVE_PAGE_SIZE = 50;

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

// Warm off-white, sans body, mono labels, after the brief design; dark when the device is.
const CSS = `*{box-sizing:border-box}
body{font:16px/1.55 -apple-system,system-ui,"Helvetica Neue",sans-serif;max-width:40rem;margin:0 auto;padding:2rem 1.1rem 3rem;color:#2b2722;background:#f7f3ec;overflow-wrap:anywhere}
a{color:inherit}h1{font-size:1.5rem;font-weight:650;margin:0 0 .25rem;letter-spacing:-.01em}
.mono,.label,.kind,.time,.pager,.filters{font-family:"Berkeley Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.75rem;letter-spacing:.04em}
.label{text-transform:uppercase;color:#8a8073}
.filters{display:flex;gap:.4rem;flex-wrap:wrap;margin:1.25rem 0 .5rem}
.filters a{padding:.15rem .65rem;border:1px solid #d9d0c2;border-radius:1rem;text-decoration:none;color:#5c5448}
.filters a[aria-current]{background:#2b2722;border-color:#2b2722;color:#f7f3ec}
h2{margin:1.75rem 0 .35rem;padding-bottom:.3rem;border-bottom:1px solid #e3dbcf;font-weight:400}
ul{list-style:none;margin:0;padding:0}li{padding:.45rem 0;border-bottom:1px solid #eee7dc}
li a{display:flex;gap:.75rem;align-items:baseline;text-decoration:none}li a:hover .title{text-decoration:underline}
.time{color:#8a8073;min-width:3rem}.kind{min-width:4.5rem;text-transform:uppercase;color:#a0522d}.kind-evening{color:#4a5a8a}.kind-other{color:#6b7a5a}
.title{flex:1}.meta{color:#8a8073;font-size:.85rem}
.pager{display:flex;justify-content:space-between;align-items:center;margin-top:1.5rem}
@media(prefers-color-scheme:dark){body{color:#ebe5da;background:#1b1916}.label,.time,.meta{color:#9a9183}
.filters a{border-color:#3a352e;color:#c9c1b4}.filters a[aria-current]{background:#ebe5da;border-color:#ebe5da;color:#1b1916}
h2{border-color:#3a352e}li{border-color:#2c2925}.kind{color:#e0a07a}.kind-evening{color:#a3b2e0}.kind-other{color:#b5c49f}}`;

const KIND_LABEL: Record<BriefKind, string> = { morning: "Morning", evening: "Evening", other: "Other" };

/**
 * The archive: newest first, grouped by local date, ARCHIVE_PAGE_SIZE to a page, with a kind
 * filter and newer/older paging as plain links (no script, no form). Titles are escaped.
 */
export function archivePage(db: DB, pages: Signer, tz: string, sp: URLSearchParams = new URLSearchParams()): string {
  const k = sp.get("k") ?? "";
  const v = parseArchiveView(sp);
  const total = countBriefs(db, { kind: v.kind });
  const pageCount = Math.max(1, Math.ceil(total / ARCHIVE_PAGE_SIZE));
  const page = Math.min(v.page, pageCount);
  const rows = listBriefs(db, { kind: v.kind, max: ARCHIVE_PAGE_SIZE, offset: (page - 1) * ARCHIVE_PAGE_SIZE });

  const groups: string[] = [];
  let day = "";
  let items: string[] = [];
  const flush = () => {
    if (items.length) groups.push(`<h2 class="label">${escapeHtml(day)}</h2><ul>${items.join("")}</ul>`);
    items = [];
  };
  for (const r of rows) {
    const w = briefWhen(r.created_at, tz);
    if (w.day !== day) (flush(), (day = w.day));
    items.push(
      `<li><a href="${escapeHtml(briefLink(pages, r.id))}"><span class="time">${w.time}</span><span class="kind kind-${r.kind}">${KIND_LABEL[r.kind]}</span><span class="title">${escapeHtml(r.title)}</span></a></li>`,
    );
  }
  flush();

  const filter = (kind: BriefKind | undefined, label: string) =>
    `<a href="${escapeHtml(viewHref(k, { kind, page: 1 }))}"${v.kind === kind ? ' aria-current="page"' : ""}>${label}</a>`;
  const filters = `<nav class="filters" aria-label="Kind">${filter(undefined, "All")}${BRIEF_KINDS.map((x) => filter(x, KIND_LABEL[x])).join("")}</nav>`;
  const pager = pageCount > 1
    ? `<nav class="pager">${page > 1 ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page - 1 }))}" rel="prev">← Newer</a>` : "<span></span>"}<span class="label">Page ${page} of ${pageCount}</span>${page < pageCount ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page + 1 }))}" rel="next">Older →</a>` : "<span></span>"}</nav>`
    : "";

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Briefs</title><style>${CSS}</style></head><body>
<p class="label">Mormo</p><h1>Briefs</h1><p class="meta" id="count">${total} ${total === 1 ? "brief" : "briefs"}${v.kind ? ` (${v.kind})` : ""}, newest first</p>
${filters}
${groups.length ? groups.join("\n") : `<p class="meta">${v.kind ? `No ${v.kind} briefs yet.` : "No briefs yet."}</p>`}
${pager}</body></html>`;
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
