import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import type { Pages } from "./pages.js";
import { BRIEF_CSP, archiveLink as briefsArchiveLink, briefLink, briefWhen, listBriefs } from "./briefs.js";
import { activityLink } from "./activity.js";
import { REPORT_KINDS, renderReport, renderTemplate, type Item, type Report, type ReportKind, type Section } from "./report-template.js";

// Reports (wx, flights, news, charts) as private pages in the shared template: each one kept in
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

const stamp = (at: number, tz: string) => {
  const w = briefWhen(at, tz);
  return `${w.day} · ${w.time}`;
};

const footer = (pages: Signer) => [
  { label: "← home", url: homeLink(pages) },
  { label: "all reports", url: reportsArchiveLink(pages) },
];

/** One report, in the shared template, with the way home and to the archive. */
export function reportPage(pages: Signer, r: Report, at: number, tz: string): string {
  return renderReport(r, { when: stamp(at, tz), footer: footer(pages) });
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

  const sections: Section[] = [
    { title: "Kind", links: [{ label: "All", url: view(undefined, 1), current: !kind }, ...REPORT_KINDS.map((k) => ({ label: KIND_LABEL[k], url: view(k, 1), current: kind === k }))] },
  ];
  for (const r of listReports(db, { kind, max: REPORTS_PAGE_SIZE, offset: (page - 1) * REPORTS_PAGE_SIZE })) {
    const w = briefWhen(r.created_at, tz);
    const item: Item = { meta: `${w.time} · ${r.kind}`, text: r.title, url: reportLink(pages, r.id) };
    const last = sections[sections.length - 1]!;
    if (last.title === w.day) last.items!.push(item);
    else sections.push({ title: w.day, items: [item] });
  }
  if (sections.length === 1) sections.push({ title: "Nothing yet", text: kind ? `No ${kind} reports yet.` : "No reports yet." });
  if (pageCount > 1)
    sections.push({
      title: `Page ${page} of ${pageCount}`,
      links: [...(page > 1 ? [{ label: "← Newer", url: view(kind, page - 1) }] : []), ...(page < pageCount ? [{ label: "Older →", url: view(kind, page + 1) }] : [])],
    });
  const headline = `${total} ${total === 1 ? "report" : "reports"}${kind ? ` (${kind})` : ""}, newest first.`;
  return renderTemplate({ title: "Reports", headline, sections }, { label: "reports", when: stamp(now, tz), numbered: false, footer: [{ label: "← home", url: homeLink(pages) }] });
}

/** Home: the latest reports and briefs, and the way to each archive and the activity log. */
export function homePage(db: DB, pages: Signer, tz: string, now: number): string {
  const when = (at: number) => {
    const w = briefWhen(at, tz);
    return `${w.date.slice(5)} ${w.time}`;
  };
  const reports = listReports(db, { max: 8 });
  const briefs = listBriefs(db, { max: 5 });
  const sections: Section[] = [
    {
      title: "Latest reports",
      ...(reports.length ? { items: reports.map((r) => ({ meta: `${when(r.created_at)} · ${r.kind}`, text: r.title, url: reportLink(pages, r.id) })) } : { text: "No reports yet." }),
      links: [{ label: "All reports", url: reportsArchiveLink(pages) }],
    },
    {
      title: "Latest briefs",
      ...(briefs.length ? { items: briefs.map((b) => ({ meta: `${when(b.created_at)} · ${b.kind}`, text: b.title, url: briefLink(pages, b.id) })) } : { text: "No briefs yet." }),
      links: [{ label: "All briefs", url: briefsArchiveLink(pages) }],
    },
    { title: "More", links: [{ label: "Activity log", url: activityLink(pages) }] },
  ];
  return renderTemplate({ title: "Mormo", headline: "Reports, briefs and what Mormo did, newest first.", sections }, { label: "home", when: stamp(now, tz), footer: [] });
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
