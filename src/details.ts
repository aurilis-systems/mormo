// The private details pages behind system-message cards (src/cards.ts) that had none: an alert,
// an approval batch, a standing task. Self-edits already have theirs (/changes/<id>, src/changes.ts).
// Signed links only, on the pages server's tailnet, in the shared plain look (renderPage).
//
// What they show is stored text, and some of it came from outside (an alert's detail written
// from an email, a task's result written by the model after reading the web): it is fenced, so
// it reads as text and nothing in it renders as a link or markup. An approval page never shows
// the batch's code, so the page can't be used to approve anything.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import type { Pages } from "./pages.js";
import { renderPage } from "./pages.js";
import { stateText, type BatchState } from "./agent/actions.js";
import { maskCodes } from "./cli.js";
import { formatTime } from "./time.js";

type Signer = Pick<Pages, "signedLink" | "checkSigned">;

export const alertLink = (pages: Pick<Pages, "signedLink">, id: number) => pages.signedLink(`/alerts/${id}`);
export const approvalLink = (pages: Pick<Pages, "signedLink">, batch: number) => pages.signedLink(`/approvals/${batch}`);
export const taskLink = (pages: Pick<Pages, "signedLink">, id: number) => pages.signedLink(`/tasks/${id}`);

const fence = (s: string) => ["```", s.replaceAll("```", "ʼʼʼ"), "```"].join("\n");

export interface DetailsDeps {
  db: DB;
  pages: Signer;
  tz: string;
  /** How a batch stands, open or closed (Actions.state). */
  batch: (n: number, now: number) => BatchState | undefined;
  now?: () => number;
}

/** One alert: its title, severity and state, when, the full detail and its source link. */
export function alertPage(db: DB, id: number, tz: string): string | undefined {
  const a = db.prepare("SELECT id, source, severity, title, detail, link, status, created_at, updated_at, sends FROM alerts WHERE id = ?").get(id) as
    | { id: number; source: string; severity: string; title: string; detail: string; link: string | null; status: string; created_at: number; updated_at: number; sends: number }
    | undefined;
  if (!a) return undefined;
  const md = [
    `- Severity: ${a.severity}`,
    `- Status: ${a.status}`,
    `- Source: ${a.source}`,
    `- Raised: ${formatTime(a.created_at, tz)}`,
    `- Updated: ${formatTime(a.updated_at, tz)}`,
    `- Sent: ${a.sends} time${a.sends === 1 ? "" : "s"}`,
    "",
    "**Title**",
    "",
    fence(a.title),
    "",
    "**Detail**",
    "",
    fence(a.detail || "(none)"),
    ...(a.link ? ["", "**Link**", "", fence(a.link)] : []),
  ].join("\n");
  return renderPage(`Alert #${a.id}`, md);
}

/** One approval batch: how it stands and each item exactly as stored and approved, code left out. */
export function approvalPage(s: BatchState, tz: string): string {
  const items = s.items.flatMap((a) => [
    `**Item ${a.item}** · ${a.tool} · ${a.status}${a.hash ? ` · input hash \`${a.hash}\`` : ""}`,
    "",
    fence(maskCodes(a.summary, [s.code])),
    ...(a.note ? ["", fence(maskCodes(a.note, [s.code]))] : []),
    "",
  ]);
  const md = [`- State: ${stateText(s, tz)}`, `- Asked: ${formatTime(s.items[0]?.created_at ?? s.expires_at, tz)}`, `- Items: ${s.items.length}`, "", ...items].join("\n");
  return renderPage(`Approval batch ${s.batch}`, md);
}

/** One standing task: what it is, when it runs, and its latest result in full. */
export function taskPage(db: DB, id: number, tz: string): string | undefined {
  const t = db.prepare("SELECT id, kind, title, schedule, next_run, last_run, last_result, failures, status FROM tasks WHERE id = ?").get(id) as
    | { id: number; kind: string; title: string; schedule: string; next_run: number; last_run: number | null; last_result: string | null; failures: number; status: string }
    | undefined;
  if (!t) return undefined;
  const md = [
    `- Kind: ${t.kind}`,
    `- Status: ${t.status}${t.failures ? ` (${t.failures} failed run${t.failures === 1 ? "" : "s"} in a row)` : ""}`,
    `- Schedule: \`${t.schedule.replaceAll("`", "")}\``,
    `- Last run: ${t.last_run ? formatTime(t.last_run, tz) : "not yet"}`,
    `- Next run: ${t.status === "active" ? formatTime(t.next_run, tz) : "none"}`,
    "",
    "**Title**",
    "",
    fence(t.title),
    "",
    "**Latest result**",
    "",
    fence(t.last_result?.trim() || "(nothing yet)"),
  ].join("\n");
  return renderPage(`Task #${t.id}`, md);
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The route for /alerts/<id>, /approvals/<batch> and /tasks/<id>: a signed link or a 404. */
export function detailsRoute(d: DetailsDeps) {
  const now = d.now ?? Date.now;
  return async (_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    const m = /^\/(alerts|approvals|tasks)\/(\d{1,15})\/?$/.exec(url.pathname);
    const n = m ? Number(m[2]) : NaN;
    let html: string | undefined;
    if (m && d.pages.checkSigned(`/${m[1]}/${n}`, url.searchParams.get("k"))) {
      if (m[1] === "alerts") html = alertPage(d.db, n, d.tz);
      else if (m[1] === "tasks") html = taskPage(d.db, n, d.tz);
      else {
        const s = d.batch(n, now());
        html = s ? approvalPage(s, d.tz) : undefined;
      }
    }
    if (html) res.writeHead(200, { ...headers, "Content-Security-Policy": CSP, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" }).end(html);
    else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
