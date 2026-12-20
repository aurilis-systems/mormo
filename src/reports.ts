import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import type { Pages } from "./pages.js";
import { BRIEF_CSP, archiveLink as briefsArchiveLink, briefLink, briefWhen, listBriefs } from "./briefs.js";
import { activityLink } from "./activity.js";
import { formatTime } from "./time.js";
import * as ui from "./ui/index.js";
import { esc } from "./ui/index.js";
import { REPORT_KINDS, a, footerHtml, itemsHtml, renderReport, type Item, type Report, type ReportKind } from "./report-template.js";

// Reports (wx, flights, news, charts) as private pages in the shared plain look: each one kept in
// SQLite as the structured report Mormo wrote and rendered when opened, so every report, old
// or new, has the current look. Served on the tailnet pages server at signed links
// (/reports/<id>), with a signed archive at /reports and a home page at /home that links to
// reports, briefs and the activity log. Same CSP as briefs: no scripts, nothing external.

export const REPORT_SCHEMA = `
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('wx','flights','news','chart','other')),
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  spec TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_created ON reports(created_at);
`;

export interface ReportRow {
  id: number;
  kind: ReportKind;
  title: string;
  created_at: number;
}

const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);

export function saveReport(db: DB, r: Report, at: number): number {
  const title = oneLine(r.title, 200) || "Report";
  const res = db.prepare("INSERT INTO reports(kind, title, created_at, spec) VALUES(?, ?, ?, ?)").run(r.kind, title, at, JSON.stringify({ ...r, title }));
  return Number(res.lastInsertRowid);
}

export function getReport(db: DB, id: number): (ReportRow & { report: Report }) | undefined {
  const row = db.prepare("SELECT id, kind, title, created_at, spec FROM reports WHERE id = ?").get(id) as (ReportRow & { spec: string }) | undefined;
  if (!row) return undefined;
  const { spec, ...rest } = row;
  return { ...rest, report: JSON.parse(spec) as Report };
}

export function listReports(db: DB, q: { kind?: ReportKind; max?: number; offset?: number } = {}): ReportRow[] {
  const where = q.kind ? "WHERE kind = ?" : "";
  const args = q.kind ? [q.kind] : [];
  return db
    .prepare(`SELECT id, kind, title, created_at FROM reports ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, q.max ?? 50, q.offset ?? 0) as unknown as ReportRow[];
}

export function countReports(db: DB, kind?: ReportKind): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM reports ${kind ? "WHERE kind = ?" : ""}`).get(...(kind ? [kind] : [])) as { n: number }).n;
}

type Signer = Pick<Pages, "signedLink">;

export const reportLink = (pages: Signer, id: number) => pages.signedLink(`/reports/${id}`);
export const reportsArchiveLink = (pages: Signer) => pages.signedLink("/reports");
export const homeLink = (pages: Signer) => pages.signedLink("/home");

const stamp = (at: number, tz: string) => formatTime(at, tz);

const footer = (pages: Signer) => [
  { label: "← home", url: homeLink(pages) },
  { label: "all reports", url: reportsArchiveLink(pages) },
];

/** One report, in the shared plain look, with the way home and to the archive. */
export function reportPage(pages: Signer, r: Report, at: number, tz: string): string {
  return renderReport(r, { when: stamp(at, tz), home: homeLink(pages), footer: footer(pages) });
}

export const REPORTS_PAGE_SIZE = 50;

const KIND_LABEL: Record<ReportKind, string> = { wx: "Wx", flights: "Flights", news: "News", chart: "Charts", other: "Other" };

/**
 * The archive: newest first, a section per local day, REPORTS_PAGE_SIZE to a page, with kind
 * filters and newer/older paging as plain links. Links are absolute and carry the archive's own
 * key; a report's key is never reused for another path.
 */
export function reportsArchivePage(db: DB, pages: Signer, tz: string, sp: URLSearchParams, now: number): string {
  const raw = sp.get("kind") ?? "";
  const kind = (REPORT_KINDS as readonly string[]).includes(raw) ? (raw as ReportKind) : undefined;
  const total = countReports(db, kind);
  const pageCount = Math.max(1, Math.ceil(total / REPORTS_PAGE_SIZE));
  const page = Math.min(pageCount, Math.max(1, Math.min(1e6, Number.parseInt(sp.get("page") ?? "1", 10) || 1)));
  const base = reportsArchiveLink(pages);
  const view = (k: ReportKind | undefined, p: number) => `${base}${k ? `&kind=${k}` : ""}${p > 1 ? `&page=${p}` : ""}`;

  // Kind filters as the other private pages show them: one line of text links, the current one bold.
  const filters = ui.links([{ label: "All", href: view(undefined, 1), current: !kind }, ...REPORT_KINDS.map((k) => ({ label: KIND_LABEL[k], href: view(k, 1), current: kind === k }))]);
  const days: { day: string; items: Item[] }[] = [];
  for (const r of listReports(db, { kind, max: REPORTS_PAGE_SIZE, offset: (page - 1) * REPORTS_PAGE_SIZE })) {
    const w = briefWhen(r.created_at, tz);
    const item: Item = { meta: `${formatTime(r.created_at, tz)} · ${r.kind}`, text: r.title, url: reportLink(pages, r.id) };
    const last = days[days.length - 1];
    if (last?.day === w.day) last.items.push(item);
    else days.push({ day: w.day, items: [item] });
  }
  const list = days.length ? days.map((d) => ui.heading(d.day) + itemsHtml(d.items)).join("\n") : ui.empty(kind ? `No ${kind} reports yet.` : "No reports yet.");
  const paging = pageCount > 1 ? [`page ${page} of ${pageCount}`, ...(page > 1 ? [a(view(kind, page - 1), "← newer")] : []), ...(page < pageCount ? [a(view(kind, page + 1), "older →")] : [])] : [];
  const headline = `${total} ${total === 1 ? "report" : "reports"}${kind ? ` (${kind})` : ""}, newest first.`;
  return ui.page({
    title: "Reports",
    kicker: `reports · ${stamp(now, tz)}`,
    home: homeLink(pages),
    body: `<p>${esc(headline)}</p><p>${filters}</p>\n${list}`,
    footer: ui.footer([...paging, a(homeLink(pages), "← home"), "private page on your tailnet"]),
  });
}

/** Home: the latest reports and briefs, and the way to each archive and the activity log. */
export function homePage(db: DB, pages: Signer, tz: string, now: number): string {
  const when = (at: number) => formatTime(at, tz);
  const reports = listReports(db, { max: 8 });
  const briefs = listBriefs(db, { max: 5 });
  const body = [
    `<p>Reports, briefs and what Mormo did, newest first.</p>`,
    ui.heading("Latest reports", a(reportsArchiveLink(pages), "all reports")),
    reports.length ? itemsHtml(reports.map((r) => ({ meta: `${when(r.created_at)} · ${r.kind}`, text: r.title, url: reportLink(pages, r.id) }))) : ui.empty("No reports yet."),
    ui.heading("Latest briefs", a(briefsArchiveLink(pages), "all briefs")),
    briefs.length ? itemsHtml(briefs.map((b) => ({ meta: `${when(b.created_at)} · ${b.kind}`, text: b.title, url: briefLink(pages, b.id) }))) : ui.empty("No briefs yet."),
    ui.heading("More"),
    `<p>${a(activityLink(pages), "Activity log")}</p>`,
  ].join("\n");
  return ui.page({ title: "Mormo", kicker: `home · ${stamp(now, tz)}`, home: homeLink(pages), body, footer: footerHtml([]) });
}

/** Routes for /reports, /reports/<id> and /home on the tailnet pages server. Only links Mormo signed open them. */
export function reportsRoute(db: DB, pages: Signer & Pick<Pages, "checkSigned">, tz: string, now: () => number = Date.now) {
  return async (_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    const h = { ...headers, "Content-Security-Policy": BRIEF_CSP, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" };
    const k = url.searchParams.get("k");
    const one = /^\/reports\/(\d{1,15})\/?$/.exec(url.pathname);
    const r = one && pages.checkSigned(`/reports/${Number(one[1])}`, k) ? getReport(db, Number(one[1])) : undefined;
    if (r) res.writeHead(200, h).end(reportPage(pages, r.report, r.created_at, tz));
    else if (/^\/reports\/?$/.test(url.pathname) && pages.checkSigned("/reports", k)) res.writeHead(200, h).end(reportsArchivePage(db, pages, tz, url.searchParams, now()));
    else if (/^\/home\/?$/.test(url.pathname) && pages.checkSigned("/home", k)) res.writeHead(200, h).end(homePage(db, pages, tz, now()));
    else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
